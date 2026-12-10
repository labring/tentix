import { assertActiveSession, SessionError, type SessionIdentity, type SessionPayload } from "@/utils/session";
import { canAccessTicket, createGuardedSocket, disposeGuardedSocket, isInternalMessage, refreshGuardedSocket } from "@/utils/session-connection";
/* eslint-disable drizzle/enforce-delete-with-where */
import * as schema from "@/db/schema.ts";
import { MyCache } from "@/utils/cache.ts";
import { areaRegionUuidMap, WS_TOKEN_EXPIRY_TIME } from "@/utils/const.ts";
import {
  connectDB,
  logError,
  logInfo,
  plainTextToTipTapJSON,
  textToTipTapJSON,
  saveMessageReadStatus,
  saveMessageToDb,
  withdrawMessage,
  isFeishuConfigured,
} from "@/utils/index.ts";
import { getAIResponse, workflowCache } from "@/utils/kb/workflow-cache.ts";
import {
  AI_FAILURE_HANDOFF_REASON,
  getAIFailureNoticeText,
  shouldSkipAIForHandoff,
} from "@/utils/kb/ai-failure-handoff.ts";
import {
  emitHandoffEvent,
  HandoffEventTypes,
} from "@/utils/events/handoff/handoff-events.ts";
import { parseSealosJWT } from "@/utils/jwt.ts";
import type { RagTrace, RagTraceHit } from "@/utils/kb/types.ts";
import { runWithInterval } from "@/utils/runtime.ts";
import { upgradeWebSocket, WS_CLOSE_CODE } from "@/utils/websocket.ts";
import {
  MessageEmitter,
  RoomEmitter,
  roomObserveEmitter,
} from "@/utils/pubSub.ts";
import {
  JSONContentZod,
  userRoleType,
  wsMsgClientSchema,
  wsMsgClientType,
} from "@/utils/types.ts";
import { zValidator } from "@hono/zod-validator";
import { UUID } from "crypto";
import { and, count, eq, desc } from "drizzle-orm";
import { describeRoute } from "hono-openapi";
import { resolver } from "hono-openapi/zod";
import { streamSSE } from "hono/streaming";
import { HTTPException } from "hono/http-exception";
import NodeCache from "node-cache";
import { z } from "zod";
import {
  markUserSealosKubeconfigRefreshPending,
  SEALOS_KUBECONFIG_EXPIRED_WS_ERROR,
  setUserSealosKubeconfig,
  touchUserSealosKubeconfig,
} from "@/utils/sealos-kubeconfig-session.ts";
import { authMiddleware, factory } from "../middleware.ts";
import { sendUnreadSSE, sendWsMessage, wsInstance } from "./tools.ts";
import {
  FileValidationError,
  FileValidationUnavailableError,
} from "@/utils/file-validation.ts";

const msgEmitter = new MessageEmitter();
const roomEmitter = new RoomEmitter();
const broadcastToRoom = roomEmitter.broadcastToRoom.bind(roomEmitter);

// Helpers: 判断房间是否存在非 customer 的真人（排除 system/ai）
const HUMAN_STAFF_ROLES: userRoleType[] = ["agent", "technician", "admin"];

function hasNonCustomerHumanInRoom(roomId: string): boolean {
  for (const role of HUMAN_STAFF_ROLES) {
    if (roomEmitter.hasRoleInRoom(roomId, role)) return true;
  }
  return false;
}

// Token management
interface TokenData {
  userId: number;
  session: SessionPayload;
  expiresAt: number;
  sealosArea?: string;
}

const tokenMap = new Map<string, TokenData>();

const generateToken = (
  userId: number,
  session: SessionPayload,
  sealosArea?: string,
): string => {
  const token = crypto.randomUUID();
  tokenMap.set(token, {
    userId,
    session,
    ...(sealosArea ? { sealosArea } : {}),
    expiresAt: Date.now() + WS_TOKEN_EXPIRY_TIME,
  });
  return token;
};

const validateToken = (token: string): TokenData | null => {
  const data = tokenMap.get(token);
  if (!data) return null;

  if (Date.now() > data.expiresAt) {
    tokenMap.delete(token);
    return null;
  }

  return data;
};

// Clean up expired tokens periodically
setInterval(() => {
  for (const [token, data] of tokenMap.entries()) {
    if (Date.now() > data.expiresAt) {
      tokenMap.delete(token);
    }
  }
}, 120000); // Clean up every 2 minutes

const roomCustomerMap = new Map<string, UUID>();

// 获取工单最后一条消息的函数
async function getLastMessageFromTicket(ticketId: string) {
  const db = connectDB();

  try {
    const lastMessage = await db.query.chatMessages.findFirst({
      where: eq(schema.chatMessages.ticketId, ticketId),
      orderBy: [desc(schema.chatMessages.createdAt)],
      columns: {
        id: true,
        senderId: true,
        createdAt: true,
        isInternal: true,
      },
    });

    return lastMessage;
  } catch (error) {
    logError("Error getting last message from ticket:", error);
    return null;
  }
}

// 处理用户离开时的工单状态更新
async function handleUserLeaveStatusUpdate(
  ticketId: string,
  userId: number,
  role: userRoleType,
) {
  const db = connectDB();

  try {
    // 1. 获取工单当前状态
    const ticket = await db.query.tickets.findFirst({
      where: eq(schema.tickets.id, ticketId),
      columns: {
        status: true,
      },
    });

    // 2. 如果工单已解决，则不进行任何操作
    if (ticket?.status === "resolved") {
      logInfo(
        `Ticket ${ticketId} is already resolved, no status change on user leave.`,
      );
      return;
    }

    // 3. 获取工单的最后一条消息
    // TODO: 看下索引优化是否有优化空间
    const lastMessage = await getLastMessageFromTicket(ticketId);

    // 如果没有消息，或最后一条消息不是该用户发的，则不进行任何操作
    if (!lastMessage || lastMessage.senderId !== userId) {
      return;
    }

    // 4. 根据角色更新状态
    if (role === "customer") {
      // 如果状态已经是 pending，则不进行任何操作
      if (ticket?.status === "pending") {
        return;
      }
      // 客户离开，且最后一条消息是自己发的，状态变为 pending
      await db.transaction(async (tx) => {
        await tx
          .update(schema.tickets)
          .set({
            status: "pending",
            updatedAt: new Date().toISOString(),
          })
          .where(eq(schema.tickets.id, ticketId));

        await tx.insert(schema.ticketHistory).values({
          ticketId,
          type: "update",
          meta: userId,
          description:
            "Status automatically changed to pending - customer left after sending last message",
          operatorId: userId,
        });
      });

      logInfo(
        `Ticket ${ticketId} status changed to pending - customer left after sending last message`,
      );
    } else if (role === "agent") {
      // 如果状态已经是 in_progress，则不进行任何操作
      if (ticket?.status === "in_progress") {
        return;
      }
      // Agent 离开，且最后一条消息是自己发的，状态变为 in_progress
      await db.transaction(async (tx) => {
        await tx
          .update(schema.tickets)
          .set({
            status: "in_progress",
            updatedAt: new Date().toISOString(),
          })
          .where(eq(schema.tickets.id, ticketId));

        await tx.insert(schema.ticketHistory).values({
          ticketId,
          type: "update",
          meta: userId,
          description:
            "Status automatically changed to in_progress - agent left after sending last message",
          operatorId: userId,
        });
      });

      logInfo(
        `Ticket ${ticketId} status changed to in_progress - agent left after sending last message`,
      );
    }
  } catch (error) {
    logError("Error updating ticket status on user leave:", error);
    throw error;
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace aiHandler {
  // Cache to track AI response counts for each ticket
  const aiResponseCountCache = new NodeCache({
    stdTTL: 24 * 60 * 60, // 24 hours
    checkperiod: 60 * 60 * 12,
  });

  export const MAX_AI_RESPONSES_PER_TICKET =
    global.customEnv.MAX_AI_RESPONSES_PER_TICKET;

  // In-flight lock set and timeout map to avoid concurrent AI runs per ticket
  const aiProcessingSet = new Set<string>();
  const AI_PROCESSING_TIMEOUT = 300000; // 5 minute
  const aiProcessingTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

  export function isAIInFlight(ticketId: string) {
    return aiProcessingSet.has(ticketId);
  }

  export function clearAIInFlight(ticketId: string) {
    aiProcessingSet.delete(ticketId);
    const timeout = aiProcessingTimeouts.get(ticketId);
    if (timeout) {
      clearTimeout(timeout);
      aiProcessingTimeouts.delete(ticketId);
    }
  }

  export async function getCurrentAIMsgCount(ticketId: string) {
    // Check if we've reached the AI response limit for this ticket
    let currentCount = aiResponseCountCache.get<number>(ticketId);
    if (currentCount === undefined) {
      const db = connectDB();
      const [num] = await db
        .select({
          count: count(),
        })
        .from(schema.chatMessages)
        .innerJoin(
          schema.users,
          eq(schema.chatMessages.senderId, schema.users.id),
        )
        .where(
          and(
            eq(schema.chatMessages.ticketId, ticketId),
            eq(schema.users.role, "ai"),
            eq(schema.chatMessages.isInternal, false),
          ),
        );
      currentCount = num?.count ?? 0;
      aiResponseCountCache.set(ticketId, currentCount);
    }
    return currentCount;
  }

  // AI 最终生成失败：转人工，并只给客户发一次固定说明；之后该工单不再自动回复
  async function handoffAfterAIFailure(
    ticketId: string,
    aiUserId: number,
    beforeCount: number,
  ) {
    const db = connectDB();
    const ticket = await db.query.tickets.findFirst({
      where: (t, { eq }) => eq(t.id, ticketId),
    });
    // 处理期间工单被解决，或工作人员已进入对话：不打扰
    if (!ticket || ticket.status === "resolved") return;
    if (hasNonCustomerHumanInRoom(ticketId)) return;

    // 唯一约束保证同一工单只插入一次；已有转人工记录说明处理过，静默结束
    const [record] = await db
      .insert(schema.handoffRecords)
      .values({
        ticketId: ticket.id,
        handoffReason: AI_FAILURE_HANDOFF_REASON,
        customerId: ticket.customerId,
        assignedAgentId: ticket.agentId,
      })
      .onConflictDoNothing()
      .returning();
    if (!record) {
      logInfo(`Ticket ${ticketId} already has a handoff record, skip AI failure notice.`);
      return;
    }

    if (ticket.status !== "pending") {
      await db
        .update(schema.tickets)
        .set({
          status: "pending",
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.tickets.id, ticket.id));
    }

    const savedNotice = await saveMessageToDb(
      ticketId,
      aiUserId,
      plainTextToTipTapJSON(
        getAIFailureNoticeText(isFeishuConfigured(), (key, options) =>
          global.i18n!.t(key, options),
        ),
      ),
      false,
    );
    if (savedNotice) {
      const latest = aiResponseCountCache.get<number>(ticketId) ?? beforeCount;
      aiResponseCountCache.set(ticketId, latest + 1);
      broadcastToRoom(ticketId, {
        type: "new_message",
        messageId: savedNotice.id,
        roomId: ticketId,
        userId: aiUserId,
        content: savedNotice.content,
        timestamp: new Date(savedNotice.createdAt).getTime(),
        isInternal: false,
      });
    }

    setImmediate(() => {
      emitHandoffEvent(HandoffEventTypes.NOTIFICATION_SENT, {
        record,
        ticket,
        channel: "feishu",
      });
    });
  }

  export async function handleAIResponse(
    ws: wsInstance,
    ticketId: string,
    _content?: JSONContentZod | string[],
  ) {
    const db = connectDB();
    // 如果房间存在非 customer 的真人，则 AI 不参与回复
    if (hasNonCustomerHumanInRoom(ticketId)) {
      logInfo(`Skip AI response for ${ticketId}: non-customer human present.`);
      return;
    }
    // Skip if there's already an AI task running for this ticket
    if (aiProcessingSet.has(ticketId)) {
      logInfo(`AI already responding for ticket ${ticketId}, skip trigger.`);
      return;
    }
    aiProcessingSet.add(ticketId);
    const timeoutId = setTimeout(() => {
      clearAIInFlight(ticketId);
      logError(`AI processing timeout for ticket ${ticketId}`);
    }, AI_PROCESSING_TIMEOUT);
    aiProcessingTimeouts.set(ticketId, timeoutId);

    try {
      // ai 不响应 closed 状态的工单 和 已经转人工的工单
      const ticket = await db.query.tickets.findFirst({
        where: (t, { eq }) => eq(t.id, ticketId),
        columns: {
          id: true,
          title: true,
          description: true,
          module: true,
          category: true,
          status: true,
        },
      });

      if (!ticket || ticket.status === "resolved") {
        logInfo(`Ticket ${ticketId} is closed or not found, skip AI response.`);
        clearAIInFlight(ticketId);
        return;
      }

      const handoffRecord = await db.query.handoffRecords.findFirst({
        where: (h, { eq }) => eq(h.ticketId, ticketId),
        columns: {
          id: true,
          notificationSent: true,
          handoffReason: true,
          priority: false,
          sentiment: false,
        },
      });

      if (shouldSkipAIForHandoff(handoffRecord)) {
        logInfo(`Ticket ${ticketId} has already been handoff, skip AI response.`);
        clearAIInFlight(ticketId);
        return;
      }

      // Baseline count to ensure consistent increment
      const beforeCount = aiResponseCountCache.get<number>(ticketId) ?? 0;

      const aiUserId =
        workflowCache.getAiUserId(ticket.module) ??
        workflowCache.getFallbackAiUserId();

      if (!aiUserId) {
        clearAIInFlight(ticketId);
        sendWsMessage(ws, {
          type: "error",
          error: "Tentix Ai is not configured.",
        });
        return;
      }

      runWithInterval(
        () => getAIResponse(ticket),
        () =>
          broadcastToRoom(ticketId, {
            type: "user_typing",
            userId: aiUserId,
            roomId: ticketId,
            timestamp: Date.now(),
          }),
        2000,
        async (result) => {
          try {
            if (
              typeof result.response !== "string" ||
              result.response.trim() === ""
            ) {
              logError(`Invalid or empty AI response skipped for ticket ${ticketId}`);
              return;
            }

            const JSONContent = textToTipTapJSON(result.response);
            const savedAIMessage = await saveMessageToDb(
              ticketId,
              aiUserId,
              JSONContent,
              false,
            );
            if (!savedAIMessage) {
              return;
            }

            // Increment the AI response count for this ticket (use latest value)
            const latest =
              aiResponseCountCache.get<number>(ticketId) ?? beforeCount;
            aiResponseCountCache.set(ticketId, latest + 1);

            broadcastToRoom(ticketId, {
              type: "new_message",
              messageId: savedAIMessage.id,
              roomId: ticketId,
              userId: aiUserId,
              content: savedAIMessage.content,
              timestamp: new Date(savedAIMessage.createdAt).getTime(),
              isInternal: false,
            });

            if (result.ragTrace) {
              try {
                const traceMessage = formatRagTraceMessage(
                  result.ragTrace,
                  savedAIMessage.id,
                );
                const savedTraceMessage = await saveMessageToDb(
                  ticketId,
                  aiUserId,
                  plainTextToTipTapJSON(traceMessage),
                  true,
                );
                if (savedTraceMessage) {
                  broadcastInternalMessage(ticketId, aiUserId, savedTraceMessage);
                }
              } catch (error) {
                logError("Error saving RAG trace message:", error);
              }
            }
          } finally {
            // Always clear lock and timeout
            clearAIInFlight(ticketId);
          }
        },
        async (error: unknown) => {
          logError("Error handling AI response:", error);
          try {
            await handoffAfterAIFailure(ticketId, aiUserId, beforeCount);
          } catch (handoffError) {
            logError("Error handing off after AI failure:", handoffError);
          } finally {
            // Clear lock and timeout on error
            clearAIInFlight(ticketId);
          }
        },
      );
    } catch (error) {
      logError("Error preparing AI response:", error);
      clearAIInFlight(ticketId);
      sendWsMessage(ws, {
        type: "error",
        error: "Some error occurred in AI response.",
      });
    }
  }
}

// ai 处理
msgEmitter.on("new_message", async function ({ ws, ctx, message }) {
  if (aiHandler.MAX_AI_RESPONSES_PER_TICKET <= 0) {
    return;
  }
  if (ctx.role === "customer") {
    // 如果房间存在非 customer 的真人，则 AI 不参与回复
    if (hasNonCustomerHumanInRoom(ctx.roomId)) {
      return;
    }
    const currentCount = await aiHandler.getCurrentAIMsgCount(ctx.roomId);
    // Only trigger AI when strictly below the limit
    if (currentCount < aiHandler.MAX_AI_RESPONSES_PER_TICKET) {
      aiHandler.handleAIResponse(ws, ctx.roomId, message.content);
    }
  }
});

// 广播消息
msgEmitter.on("new_message", function ({ ws, ctx, message }) {
  const broadcastExclude = message.isInternal
    ? getInternalMessageBroadcastExclude(ctx.roomId, ctx.clientId)
    : [ctx.clientId];
  // Broadcast message to room
  broadcastToRoom(
    ctx.roomId,
    {
      type: "new_message",
      messageId: message.messageId,
      roomId: ctx.roomId,
      userId: ctx.userId,
      content: message.content,
      timestamp: message.timestamp,
      isInternal: message.isInternal,
    },
    broadcastExclude,
  );
  sendWsMessage(ws, {
    type: "message_sent",
    tempId: message.tempId ?? 0,
    messageId: message.messageId,
    roomId: ctx.roomId,
    timestamp: message.timestamp,
  });
});

function getInternalMessageBroadcastExclude(
  roomId: string,
  senderClientId?: string,
): string[] {
  const excluded = new Set<string>();
  if (senderClientId) excluded.add(senderClientId);
  for (const clientId of getCustomerClientIds(roomId)) {
    excluded.add(clientId);
  }
  return Array.from(excluded);
}

function getCustomerClientIds(roomId: string): string[] {
  const roomUsers = roomEmitter.roomUserRoles.get(roomId);
  if (!roomUsers) return [];
  return Array.from(roomUsers.entries())
    .filter(([, userInfo]) => userInfo.role === "customer")
    .map(([clientId]) => clientId);
}

function broadcastInternalMessage(
  ticketId: string,
  userId: number,
  message: NonNullable<Awaited<ReturnType<typeof saveMessageToDb>>>,
) {
  broadcastToRoom(
    ticketId,
    {
      type: "new_message",
      messageId: message.id,
      roomId: ticketId,
      userId,
      content: message.content,
      timestamp: new Date(message.createdAt).getTime(),
      isInternal: true,
    },
    getInternalMessageBroadcastExclude(ticketId),
  );
}

function formatRagTraceMessage(trace: RagTrace, aiMessageId: number): string {
  const lines = [
    `RAG 召回证据：${formatRagStatus(trace)}`,
    `关联 AI 回复：#${aiMessageId}`,
    `客户问题：${trace.userQuery || "（空）"}`,
  ];

  if (trace.generatedQueries.length > 0) {
    lines.push(`检索词：${trace.generatedQueries.join(" / ")}`);
  }
  if (trace.moduleFilter) {
    lines.push(`模块过滤：${trace.moduleFilter}`);
  }
  if (typeof trace.durationMs === "number") {
    lines.push(`耗时：${trace.durationMs}ms`);
  }
  if (trace.reason) {
    lines.push(`原因：${trace.reason}`);
  }

  if (trace.hits.length === 0) {
    return lines.join("\n");
  }

  lines.push("", "召回条目：");
  for (const hit of trace.hits) {
    lines.push(formatRagTraceHit(hit));
  }
  lines.push("", "完整正文请到知识库面板按 sourceId 搜索，再查看对应 chunk。");
  return lines.join("\n");
}

function formatRagStatus(trace: RagTrace): string {
  if (trace.status === "skipped") return "未检索";
  if (trace.status === "search_failed") return "检索失败";
  if (trace.status === "no_results") return "已检索，但无命中";
  return `已检索，命中 ${trace.hits.length} 条`;
}

function formatRagTraceHit(hit: RagTraceHit): string {
  const title =
    getMetadataText(hit.metadata, "entry_title") ||
    getMetadataText(hit.metadata, "doc_name") ||
    "未命名知识";
  const docName = getMetadataText(hit.metadata, "doc_name");
  const revision = getMetadataText(hit.metadata, "revision");
  const category = getMetadataText(hit.metadata, "category");
  const scoreText = `${Math.round(hit.score * 100)}%`;
  const providedChunkIds = hit.provided
    .map((chunk) => formatChunkId(chunk.chunk_id))
    .join(", ");
  const lines = [
    "",
    `【${hit.rank}】${formatSourceType(hit.source_type)}｜${title}｜score ${scoreText}`,
    `sourceId: ${hit.source_id || "（无）"}`,
    `命中：chunk ${formatChunkId(hit.matched.chunk_id)}`,
    `提供：chunk ${providedChunkIds || "无"}`,
  ];

  const metaParts = [
    docName && `文档：${docName}`,
    revision && `版本：${revision}`,
    category && `分类：${category}`,
  ].filter(Boolean);
  if (metaParts.length > 0) {
    lines.push(metaParts.join("｜"));
  }
  return lines.join("\n");
}

function formatSourceType(sourceType: RagTraceHit["source_type"]): string {
  if (sourceType === "favorited_conversation") return "精选案例";
  if (sourceType === "historical_ticket") return "历史工单";
  return "通用知识";
}

function formatChunkId(chunkId: number | undefined): string {
  return typeof chunkId === "number" ? String(chunkId) : "未知";
}

function getMetadataText(metadata: unknown, key: string): string {
  if (!metadata || typeof metadata !== "object") return "";
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

// 广播消息到观察者 sse 通知
msgEmitter.on("new_message", function (...[props]) {
  roomObserveEmitter.emit("new_message", {
    roomId: props.ctx.roomId,
    userId: props.ctx.userId,
    content: props.message.content,
    tempId: props.message.tempId,
    messageId: props.message.messageId,
    timestamp: props.message.timestamp,
    isInternal: props.message.isInternal,
  });
});

roomEmitter.on("user_join", async function ({ clientId, roomId, role, ws }) {
  if (role === "customer") {
    // 多设备消息不同步，因为一个 roomId 只能存一个 客户的 客服端 id，多设备只存储一个，后面覆盖前面
    // 优化点，改为 userId 存储，而不是 clientId，解决多设备消息不同步问题
    roomCustomerMap.set(roomId, clientId);
    const currentCount = await aiHandler.getCurrentAIMsgCount(roomId);
    if (aiHandler.MAX_AI_RESPONSES_PER_TICKET <= 0) {
      return;
    }
    // 第一条欢迎信息
    if (currentCount === 0) {
      // Skip if AI is already in flight to avoid duplicate welcome
      if (aiHandler.isAIInFlight(roomId)) {
        return;
      }
      // 如果房间存在非 customer 的真人，则 AI 不参与欢迎回复
      if (hasNonCustomerHumanInRoom(roomId)) {
        return;
      }
      const db = connectDB();
      db.query.tickets
        .findFirst({
          columns: {
            title: true,
            description: true,
            errorMessage: true,
          },
          where: eq(schema.tickets.id, roomId),
        })
        .then((ticket) => {
          if (ticket) {
            aiHandler.handleAIResponse(ws, roomId);
          }
        });
    }
  }
});

const chatRouter = factory
  .createApp()
  .get(
    "/token",
    authMiddleware,
    describeRoute({
      tags: ["Chat"],
      description: "Get WebSocket connection token",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                z.object({
                  token: z.string(),
                  expiresIn: z.number(),
                  sealosKubeconfigUpdated: z.boolean().optional(),
                }),
              ),
            },
          },
        },
      },
    }),
    async (c) => {
      const userId = Number(c.var.userId);
      const role = c.var.role;

      const rawSealosKubeconfig = c.req.header("x-sealos-kubeconfig");
      const rawSealosToken = c.req.header("x-sealos-token");

      let sealosArea: string | undefined;
      let sealosKubeconfigUpdated: boolean | undefined;

      if (rawSealosToken) {
        if (!global.customEnv.SEALOS_APP_TOKEN) {
          return c.json({ message: "SEALOS_APP_TOKEN not configured" }, 500);
        }

        let decodedToken: string;
        let decodedKubeconfig: string | null = null;

        try {
          decodedToken = decodeURIComponent(rawSealosToken);
          if (rawSealosKubeconfig !== undefined) {
            decodedKubeconfig = decodeURIComponent(rawSealosKubeconfig);
          }
        } catch {
          return c.json(
            { message: "Invalid Sealos credential headers" },
            400,
          );
        }

        if (
          !decodedToken.trim() ||
          (decodedKubeconfig !== null && !decodedKubeconfig.trim())
        ) {
          return c.json(
            { message: "Sealos token and kubeconfig cannot be empty" },
            400,
          );
        }

        let sealosJwtPayload: ReturnType<typeof parseSealosJWT>;
        try {
          sealosJwtPayload = parseSealosJWT(
            decodedToken,
            global.customEnv.SEALOS_APP_TOKEN,
          );
        } catch {
          return c.json({ message: "Invalid Sealos session token" }, 400);
        }

        const matchingAreas = Object.entries(areaRegionUuidMap)
          .filter(([, regionUid]) => regionUid === sealosJwtPayload.regionUid)
          .map(([area]) => area);
        const [verifiedArea] = matchingAreas;

        if (!verifiedArea || matchingAreas.length !== 1) {
          return c.json(
            { message: "Unsupported or ambiguous Sealos region" },
            400,
          );
        }

        const sealosIdentity =
          await c.var.db.query.userIdentities.findFirst({
            where: and(
              eq(schema.userIdentities.userId, userId),
              eq(schema.userIdentities.provider, "sealos"),
              eq(
                schema.userIdentities.providerUserId,
                sealosJwtPayload.userId,
              ),
            ),
            columns: { id: true },
          });

        if (!sealosIdentity) {
          return c.json(
            { message: "Sealos session does not belong to current user" },
            403,
          );
        }

        sealosArea = verifiedArea;
        sealosKubeconfigUpdated =
          decodedKubeconfig !== null
            ? setUserSealosKubeconfig(userId, sealosArea, decodedKubeconfig)
            : false;
      }

      // Generate WebSocket token
      const wsToken = generateToken(userId, { v: 2, userId, sessionId: c.var.sessionId, tokenVersion: c.var.tokenVersion, expireTime: c.var.expireTime }, sealosArea);
      return c.json({
        token: wsToken,
        expiresIn: WS_TOKEN_EXPIRY_TIME / 1000, // Convert to seconds
        ...(sealosKubeconfigUpdated !== undefined
          ? { sealosKubeconfigUpdated }
          : {}),
      });
    },
  )
  .get(
    "/onlineClients",
    authMiddleware,
    describeRoute({
      tags: ["Chat"],
      description: "Get online clients",
    }),
    async (c) => {
      return c.json({
        onlineClients: Array.from(roomEmitter.roomsMap.entries()).map(
          ([key, value]) => ({
            roomId: key,
            clients: Array.from(value.keys()),
          }),
        ),
      });
    },
  )
  .get(
    "/ws",
    describeRoute({
      tags: ["Chat"],
      description: "Chat endpoint",
    }),
    zValidator(
      "query",
      z.object({
        token: z.string(),
        ticketId: z.string(),
      }),
    ),
    upgradeWebSocket(async (c) => {
      // Generate a unique client ID
      const clientId = crypto.randomUUID();
      const { token, ticketId } = c.req.query();

      if (!ticketId) {
        return {
          onOpen(_evt, ws) {
            ws.close(WS_CLOSE_CODE.POLICY_VIOLATION, "Ticket ID is required");
          },
        };
      }

      if (ticketId.length !== 13) {
        return {
          onOpen(_evt, ws) {
            ws.close(WS_CLOSE_CODE.POLICY_VIOLATION, "Invalid ticket ID");
          },
        };
      }

      // Validate token
      const tokenData = validateToken(token!);
      if (!tokenData) {
        logError(
          `WebSocket token validation failed - ticketId: ${ticketId}, clientId: ${clientId}`,
        );
        return {
          onOpen(_evt, ws) {
            ws.close(
              WS_CLOSE_CODE.UNAUTHORIZED,
              "Invalid or expired WebSocket token.",
            );
          },
        };
      }

      let parentIdentity: SessionIdentity;
      try {
        parentIdentity = await assertActiveSession(c.var.db, tokenData.session);
      } catch (error) {
        return { onOpen(_event, ws) {
          ws.close(error instanceof SessionError ? WS_CLOSE_CODE.UNAUTHORIZED : WS_CLOSE_CODE.SERVER_ERROR, "Session unavailable");
        } };
      }
      const { userId, sealosArea } = tokenData;
      let role = parentIdentity.role;
      let guardedSocket: wsInstance | undefined;
      let connectionClosed = false;
      const guard = (ws: wsInstance) => {
        guardedSocket ??= createGuardedSocket(ws, tokenData.session, async (current, message) => {
          if (!(await canAccessTicket(current, ticketId))) return "close";
          return current.role === "customer" && isInternalMessage(message) ? "skip" : "deliver";
        });
        return guardedSocket;
      };

      // Check if user has permission to access this ticket
      const roomMembers = await MyCache.getTicketMembers(ticketId);

      if (
        role === "customer" &&
        !roomMembers.map((member) => member.id).includes(userId)
      ) {
        return {
          onOpen(_evt, ws) {
            ws.close(
              WS_CLOSE_CODE.POLICY_VIOLATION,
              "You do not have permission to access this ticket.",
            );
          },
        };
      }

      try {
        return {
          async onOpen(_evt, ws) {
            if (connectionClosed) return;
            ws = guard(ws);
            try {
              role = (await refreshGuardedSocket(ws)).role;
            } catch (error) {
              if (connectionClosed) return;
              throw error;
            }
            if (connectionClosed) return;
            logInfo(`Client connected: ${clientId}, UserId: ${userId}`);

            roomEmitter.emit("user_join", {
              clientId,
              roomId: ticketId,
              userId,
              role,
              ws,
            });
            sendWsMessage(ws, {
              type: "join_success",
              roomId: ticketId,
              timestamp: Date.now(),
            });
          },

          async onMessage(evt, ws) {
            ws = guard(ws);
            let messageTempId: number | undefined;
            try {
              role = (await refreshGuardedSocket(ws)).role;
              const roomRole = roomEmitter.roomUserRoles.get(ticketId)?.get(clientId);
              if (roomRole) roomRole.role = role;
              // Check if connection is alive
              const state = roomEmitter.connectionStates.get(clientId);
              if (!state?.isAlive) {
                sendWsMessage(ws, {
                  type: "error",
                  error: "Connection is not alive",
                });
                return;
              }
              // Parse the message
              const messageData = evt.data.toString();
              const data = JSON.parse(messageData);

              // Validate message format
              const validationResult = wsMsgClientSchema.safeParse(data);
              if (!validationResult.success) {
                sendWsMessage(ws, {
                  type: "error",
                  error: "Invalid message format",
                });
                logError(
                  "Invalid message format:",
                  validationResult.error.issues,
                );
                return;
              }

              const parsedMessage: wsMsgClientType = validationResult.data;
              messageTempId =
                parsedMessage.type === "message"
                  ? parsedMessage.tempId
                  : undefined;
              // Handle different message types
              switch (parsedMessage.type) {
                case "heartbeat":
                  sendWsMessage(ws, {
                    type: "heartbeat_ack",
                    timestamp: Date.now(),
                  });
                  break;
                case "heartbeat_ack":
                  roomEmitter.emit("heartbeat_ack", {
                    clientId,
                  });
                  break;

                case "message": {
                  // User is sending a message to a room
                  if (!parsedMessage.content) {
                    sendWsMessage(ws, {
                      type: "error",
                      error: "Message content is required",
                    });
                    return;
                  }

                  if (role === "customer" && sealosArea) {
                    const refreshed = touchUserSealosKubeconfig(
                      userId,
                      sealosArea,
                    );
                    if (!refreshed) {
                      markUserSealosKubeconfigRefreshPending(
                        userId,
                        sealosArea,
                      );
                      sendWsMessage(ws, {
                        type: "error",
                        error: SEALOS_KUBECONFIG_EXPIRED_WS_ERROR,
                      });
                    }
                  }

                  // Save message to database
                  const messageResult = await saveMessageToDb(
                    ticketId,
                    userId,
                    parsedMessage.content,
                    parsedMessage.isInternal ?? false,
                  );

                  if (messageResult) {
                    msgEmitter.emit("new_message", {
                      ws,
                      ctx: {
                        clientId,
                        roomId: ticketId,
                        userId,
                        role,
                      },
                      message: {
                        content: parsedMessage.content,
                        tempId: parsedMessage.tempId ?? 0,
                        messageId: messageResult.id,
                        timestamp: new Date(messageResult.createdAt).getTime(),
                        isInternal: parsedMessage.isInternal ?? false,
                      },
                    });
                  } else {
                    sendWsMessage(ws, {
                      type: "error",
                      error: "Failed to save message",
                    });
                  }
                  break;
                }
                case "typing": {
                  // Broadcast typing status to room
                  broadcastToRoom(
                    ticketId,
                    {
                      type: "user_typing",
                      userId,
                      roomId: ticketId,
                      timestamp: Date.now(),
                    },
                    clientId, // Exclude sender
                  );
                  break;
                }
                case "message_read": {
                  if (!parsedMessage.messageId) {
                    sendWsMessage(ws, {
                      type: "error",
                      error: "Something went wrong when sync read status",
                    });
                    return;
                  }

                  // Save read status to database
                  const readStatus = await saveMessageReadStatus(
                    parsedMessage.messageId,
                    userId,
                  );

                  if (readStatus) {
                    // Broadcast read status to room
                    broadcastToRoom(
                      ticketId,
                      {
                        type: "message_read_update",
                        messageId: parsedMessage.messageId,
                        userId,
                        readAt: readStatus.readAt,
                      },
                      [clientId],
                    );
                  }
                  break;
                }
                case "agent_first_message": {
                  if (role === "agent") {
                    const db = connectDB();
                    db.transaction(async (tx) => {
                      await tx
                        .update(schema.tickets)
                        .set({
                          status: "in_progress",
                        })
                        .where(eq(schema.tickets.id, ticketId));
                      await tx.insert(schema.ticketHistory).values({
                        ticketId,
                        type: "first_reply",
                        meta: 0,
                        operatorId: userId,
                      });
                    });
                  }
                  break;
                }
                case "withdraw_message": {
                  // Withdraw the message
                  const withdrawnMessage = await withdrawMessage({
                    messageId: parsedMessage.messageId,
                    ticketId,
                    operatorId: userId,
                    operatorRole: role,
                  });

                  if (withdrawnMessage) {
                    let broadcastExclude = [clientId];
                    //  这个逻辑也可以不加，因为 isInternal 消息 customer 不会收到，前端更新状态时更新不了这个消息的状态
                    if (withdrawnMessage.isInternal) {
                      broadcastExclude = [
                        clientId,
                        roomCustomerMap.get(ticketId)!,
                      ];
                    }
                    broadcastToRoom(
                      ticketId,
                      {
                        type: "message_withdrawn",
                        messageId: withdrawnMessage.id,
                        roomId: ticketId,
                        userId,
                        timestamp: Date.now(),
                        isInternal: withdrawnMessage.isInternal,
                      },
                      broadcastExclude, // Exclude sender
                    );
                  } else {
                    sendWsMessage(ws, {
                      type: "error",
                      error: "Failed to withdraw message",
                    });
                  }
                  break;
                }
              }
            } catch (error) {
              logError("Error handling WebSocket message:", error);
              sendWsMessage(ws, {
                type: "error",
                error:
                  error instanceof FileValidationError ||
                  error instanceof FileValidationUnavailableError
                    ? error.message
                    : "Internal server error",
                tempId: messageTempId,
              });
            }
          },
          onClose(_evt, ws) {
            connectionClosed = true;
            disposeGuardedSocket(guardedSocket);
            // 如果是 customer 离开首先检查 房间是否有 agent，如果没有 agent 则将 ticket 状态变为 pending，如果有 检查ticket 最近一条消息是否是自己发的，如果是则 pending
            // 如果不是 customer 离开，则检查 ticket 最近一条消息是否是自己发的，如果是自己发的 则状态改为 in progress
            handleUserLeaveStatusUpdate(ticketId, userId, role);

            roomEmitter.emit("user_leave", {
              clientId,
              roomId: ticketId,
              userId,
              role,
              ws,
            });
            logInfo(`Client disconnected: ${clientId}`);
          },

          onError(evt, ws) {
            logError(
              `Client ${clientId} UserId: ${userId} Error handling WebSocket message:`,
              evt,
            );
            ws.close();
          },
        };
      } catch (error) {
        logError("Error upgrading WebSocket:", error);
        return {
          onOpen(_evt, ws) {
            ws.close(WS_CLOSE_CODE.SERVER_ERROR, "Internal server error");
          },
        };
      }
    }),
  )
  .get(
    "/unread",
    authMiddleware,
    describeRoute({
      tags: ["Chat"],
      description: "Get unread messages. Used for sync unread messages.",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "text/event-stream": {
              schema: resolver(
                z.object({
                  data: z.string(),
                  event: z.string(),
                  id: z.string(),
                }),
              ),
            },
          },
        },
      },
    }),
    async (c) => {
      const identity: SessionPayload = { v: 2, userId: c.var.userId, sessionId: c.var.sessionId,
        tokenVersion: c.var.tokenVersion, expireTime: c.var.expireTime };
      let connectionId: string | undefined;
      const cleanup = () => {
        if (connectionId) roomObserveEmitter.unregister(identity.userId, connectionId);
      };
      return streamSSE(c, async (stream) => {
        connectionId = roomObserveEmitter.register(identity.userId, stream, async (roomId, internal) => {
          try {
            const current = await assertActiveSession(c.var.db, identity);
            if (!(await canAccessTicket(current, roomId))) return "close";
            return current.role === "customer" && internal ? "skip" : "deliver";
          } catch { return "close"; }
        });
        stream.onAbort(cleanup);
        try {
          while (!stream.closed && !stream.aborted) {
            await assertActiveSession(c.var.db, identity);
            await sendUnreadSSE(stream, "0", "heartbeat", { text: "hello" });
            await stream.sleep(10000);
          }
        } finally {
          cleanup();
          if (!stream.closed && !stream.aborted) await stream.close();
        }
      }, async (_error, stream) => {
        cleanup();
        stream.abort();
      });
    },
  )
  .post(
    "/observe",
    authMiddleware,
    describeRoute({
      tags: ["Chat"],
      description: "Observe a room",
    }),
    zValidator(
      "json",
      z.object({
        roomId: z.array(z.string()),
      }),
    ),
    async (c) => {
      const { roomId } = c.req.valid("json");
      const identity: SessionPayload = { v: 2, userId: c.var.userId, sessionId: c.var.sessionId,
        tokenVersion: c.var.tokenVersion, expireTime: c.var.expireTime };
      const current = await assertActiveSession(c.var.db, identity);
      for (const id of roomId) {
        if (!(await canAccessTicket(current, id))) throw new HTTPException(403, { message: "Forbidden" });
      }
      roomObserveEmitter.observe(c.var.userId, roomId);
      return c.body(null, 204);
    },
  );

export { chatRouter };

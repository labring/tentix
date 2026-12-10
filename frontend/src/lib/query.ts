import {
  queryOptions,
  useSuspenseQuery as useSuspenseQueryTanStack,
} from "@tanstack/react-query";
import {
  ticketPriorityEnumArray,
  ticketStatusEnumArray,
} from "tentix-server/constants";
import { apiClient } from "./api-client";

type ErrorMessage = {
  code: string;
  message: string;
  timeISO: string;
  stack: string;
};

type TicketSortBy = "createdAt" | "updatedAt";
type TicketSortOrder = "asc" | "desc";

type TicketListQueryOptions = {
  sortBy?: TicketSortBy | null;
  sortOrder?: TicketSortOrder;
  area?: string | null;
  module?: string | null;
};

// 全局声明
declare module "@tanstack/react-query" {
  interface Register {
    defaultError: ErrorMessage;
  }
}

const handler = {
  apply(
    target: typeof useSuspenseQueryTanStack,
    _this: unknown,
    argumentsList: Parameters<typeof useSuspenseQueryTanStack>,
  ) {
    // if (import.meta.env.DEV) {
    //   console.log(`suspenseQuery`, new Date().toTimeString(), argumentsList[0]);
    // }
    return target(...argumentsList);
  },
};

export const useSuspenseQuery = new Proxy(useSuspenseQueryTanStack, handler);

export const userTicketsQueryOptions = (
  pageSize = 10,
  page = 1,
  keyword?: string,
  statuses?: string[],
  readStatus?: "read" | "unread" | "all",
  allTicket?: boolean,
  id?: string,
  searchMode: "ticket" | "user" = "ticket",
  options: TicketListQueryOptions = {},
) =>
  queryOptions({
    queryKey: [
      "getUserTickets",
      pageSize,
      page,
      statuses,
      keyword,
      readStatus,
      allTicket,
      id,
      searchMode,
      options.sortBy ?? null,
      options.sortOrder ?? "desc",
      options.area ?? null,
      options.module ?? null,
    ],
    queryFn: async () => {
      const params: Record<string, string | boolean> = {
        pageSize: pageSize.toString(),
        page: page.toString(),
      };

      // 根据状态数组设置参数
      // 如果 statuses 为空数组或 undefined，则不设置任何状态参数（显示所有状态）
      if (statuses && statuses.length > 0) {
        if (statuses.includes("pending")) {
          params.pending = "true";
        }
        if (statuses.includes("in_progress")) {
          params.in_progress = "true";
        }
        if (statuses.includes("resolved")) {
          params.resolved = "true";
        }
        if (statuses.includes("scheduled")) {
          params.scheduled = "true";
        }
      }

      if (keyword && keyword.trim()) {
        params.keyword = keyword.trim();
      }

      params.searchMode = searchMode;

      if (allTicket) {
        params.allTicket = allTicket;
      }

      if (readStatus && readStatus !== "all") {
        params.readStatus = readStatus;
      }

      if (options.sortBy) {
        params.sortBy = options.sortBy;
        params.sortOrder = options.sortOrder ?? "desc";
      }

      if (options.area) {
        params.area = options.area;
      }

      if (options.module) {
        params.module = options.module;
      }

      const data = await apiClient.user.getTickets
        .$get({ query: params })
        .then((r) => r.json());
      return data;
    },
    staleTime: 0, // 数据立即过期
    refetchOnMount: true, // 每次组件挂载时重新获取
    refetchOnWindowFocus: true, // 窗口聚焦时重新获取
  });

export const allTicketsQueryOptions = (
  pageSize = 10,
  page = 1,
  keyword?: string,
  statuses?: string[],
  searchMode: "ticket" | "user" = "ticket",
  options: TicketListQueryOptions = {},
) =>
  queryOptions({
    queryKey: [
      "getAllTickets",
      pageSize,
      page,
      statuses,
      keyword,
      searchMode,
      options.sortBy ?? null,
      options.sortOrder ?? "desc",
      options.area ?? null,
      options.module ?? null,
    ],
    queryFn: async () => {
      const params: Record<string, string> = {
        pageSize: pageSize.toString(),
        page: page.toString(),
      };

      // 根据状态数组设置参数
      // 如果 statuses 为空数组或 undefined，则不设置任何状态参数（显示所有状态）
      if (statuses && statuses.length > 0) {
        if (statuses.includes("pending")) {
          params.pending = "true";
        }
        if (statuses.includes("in_progress")) {
          params.in_progress = "true";
        }
        if (statuses.includes("resolved")) {
          params.resolved = "true";
        }
        if (statuses.includes("scheduled")) {
          params.scheduled = "true";
        }
      }

      if (keyword && keyword.trim()) {
        params.keyword = keyword.trim();
      }

      params.searchMode = searchMode;

      if (options.sortBy) {
        params.sortBy = options.sortBy;
        params.sortOrder = options.sortOrder ?? "desc";
      }

      if (options.area) {
        params.area = options.area;
      }

      if (options.module) {
        params.module = options.module;
      }

      const data = await apiClient.ticket.all
        .$get({ query: params })
        .then((r) => r.json());
      return data;
    },
    staleTime: 0, // 数据立即过期
    refetchOnMount: true, // 每次组件挂载时重新获取
    refetchOnWindowFocus: true, // 窗口聚焦时重新获取
  });

export const ticketsQueryOptions = (id: string) =>
  queryOptions({
    queryKey: ["getTicket", id],
    queryFn: async () => {
      const data = await apiClient.ticket.info
        .$get({ query: { id } })
        .then((r) => r.json());
      return data;
    },
    staleTime: 0, // 数据立即过期
    refetchOnMount: true, // 每次组件挂载时重新获取
    refetchOnWindowFocus: true, // 窗口聚焦时重新获取
  });

type SealosWsCredentials = {
  token: string;
  kubeconfig?: string | null;
};

export type WsTokenResponse = {
  token: string;
  expiresIn: number;
  sealosKubeconfigUpdated?: boolean;
};

type WsTokenQueryOptionsConfig = {
  testUserId?: string;
  ticketId: string;
  sealosArea?: string | null;
  getSealosCredentials?: () => Promise<SealosWsCredentials | null>;
  onSealosKubeconfigSynced?: (
    kubeconfig: string | null,
    updated: boolean,
  ) => void;
};

export async function fetchWsToken({
  testUserId,
  getSealosCredentials,
  onSealosKubeconfigSynced,
}: Pick<
  WsTokenQueryOptionsConfig,
  "testUserId" | "getSealosCredentials" | "onSealosKubeconfigSynced"
>): Promise<WsTokenResponse> {
  let headers: Record<string, string> | undefined;
  let submittedKubeconfig: string | null = null;

  if (getSealosCredentials) {
    try {
      const sealosCredentials = await getSealosCredentials();
      if (sealosCredentials?.token) {
        headers = {
          "x-sealos-token": encodeURIComponent(sealosCredentials.token),
        };
        if (sealosCredentials.kubeconfig) {
          submittedKubeconfig = sealosCredentials.kubeconfig;
          headers["x-sealos-kubeconfig"] = encodeURIComponent(
            sealosCredentials.kubeconfig,
          );
        }
      }
    } catch (error) {
      console.warn(
        "Failed to get sealos credentials for ws token request:",
        error,
      );
    }
  }

  const res = await apiClient.chat.token.$get(
    { query: { testUserId } },
    headers ? { headers } : undefined,
  );

  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new Error(err.message || "Failed to get ws token");
  }

  const data = (await res.json()) as WsTokenResponse;
  const kubeconfigUpdated =
    Boolean(submittedKubeconfig) && data.sealosKubeconfigUpdated === true;

  if (getSealosCredentials) {
    onSealosKubeconfigSynced?.(submittedKubeconfig, kubeconfigUpdated);
    return {
      ...data,
      sealosKubeconfigUpdated: kubeconfigUpdated,
    };
  }

  return data;
}

export const wsTokenQueryOptions = ({
  testUserId,
  ticketId,
  sealosArea,
  getSealosCredentials,
  onSealosKubeconfigSynced,
}: WsTokenQueryOptionsConfig) =>
  queryOptions({
    queryKey: [
      "getWsToken",
      ticketId,
      testUserId ?? "",
      sealosArea ?? "",
      getSealosCredentials
        ? "with-sealos-credentials"
        : "without-sealos-credentials",
    ],
    queryFn: async () =>
      fetchWsToken({
        testUserId,
        getSealosCredentials,
        onSealosKubeconfigSynced,
      }),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });

export const userInfoQueryOptions = () =>
  queryOptions({
    queryKey: ["getUserInfo"],
    queryFn: async () => {
      try {
        const data = await apiClient.user.info.$get().then((r) => r.json());
        return data;
      } catch (_error) {
        return {
          id: 0,
          name: "",
          nickname: "",
          realName: "",
          avatar: "",
          role: "customer",
          email: "",
          sealosId: "",
          registerTime: "",
          level: 0,
        };
      }
    },
    enabled: window.localStorage.getItem("token") !== null,
    staleTime: 24 * 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    throwOnError: false,
    retry: false,
  });

export const ticketModulesConfigQueryOptions = () =>
  queryOptions({
    queryKey: ["getTicketModulesConfig"],
    queryFn: async () => {
      const data = await apiClient.user["ticket-module"]
        .$get()
        .then((r) => r.json());
      return data;
    },
    staleTime: 60 * 60 * 1000, // 1 hour cache
    gcTime: 24 * 60 * 60 * 1000,
  });

export const appConfigQueryOptions = () =>
  queryOptions({
    queryKey: ["getAppConfig"],
    queryFn: async () => {
      const data = await apiClient.user["app-config"]
        .$get()
        .then((r) => r.json());
      return data;
    },
    staleTime: 60 * 60 * 1000, // 1 hour cache
    gcTime: 24 * 60 * 60 * 1000,
  });

export const staffListQueryOptions = () =>
  queryOptions({
    queryKey: ["getStaffList"],
    queryFn: async () => {
      const data = await apiClient.admin.staffList.$get().then((r) => r.json());
      return data;
    },
    staleTime: 60 * 60 * 1000,
  });

export async function updateTicketStatus({
  ticketId,
  status,
  description,
}: {
  ticketId: string;
  status: (typeof ticketStatusEnumArray)[number];
  description: string;
}) {
  const res = await apiClient.ticket.updateStatus
    .$post({
      form: {
        ticketId,
        status,
        description,
      },
    })
    .then((r) => r.json());
  if (res.success) {
    return res;
  }
  throw new Error(res.message);
}

export async function updateTicketPriority({
  ticketId,
  priority,
  description,
}: {
  ticketId: string;
  priority: (typeof ticketPriorityEnumArray)[number];
  description: string;
}) {
  const res = await apiClient.ticket.upgrade
    .$post({
      json: {
        ticketId,
        priority,
        description,
      },
    })
    .then((r) => r.json());
  if (res.success) {
    return res;
  }
  throw new Error(res.message);
}

export async function joinTicketAsTechnician({
  ticketId,
}: {
  ticketId: string;
}) {
  const res = await apiClient.ticket.joinAsTechnician
    .$post({
      form: {
        ticketId,
      },
    })
    .then((r) => r.json());
  if (res.success) {
    return res;
  }
  throw new Error(res.message);
}

export async function submitMessageFeedback({
  messageId,
  ticketId,
  feedbackType,
  dislikeReasons,
  feedbackComment,
  hasComplaint,
}: {
  messageId: number;
  ticketId: string;
  feedbackType: "like" | "dislike";
  dislikeReasons?: (
    | "irrelevant"
    | "unresolved"
    | "unfriendly"
    | "slow_response"
    | "other"
  )[];
  feedbackComment?: string;
  hasComplaint?: boolean;
}) {
  const res = await apiClient.feedback.message
    .$post({
      json: {
        messageId,
        ticketId,
        feedbackType,
        dislikeReasons,
        feedbackComment,
        hasComplaint,
      },
    })
    .then((r) => r.json());
  if (res.success) {
    return res;
  }
  throw new Error(res.message);
}

export async function submitStaffFeedback({
  evaluatedId,
  ticketId,
  feedbackType,
  dislikeReasons,
  feedbackComment,
  hasComplaint,
}: {
  evaluatedId: number;
  ticketId: string;
  feedbackType: "like" | "dislike";
  dislikeReasons?: (
    | "irrelevant"
    | "unresolved"
    | "unfriendly"
    | "slow_response"
    | "other"
  )[];
  feedbackComment?: string;
  hasComplaint?: boolean;
}) {
  const res = await apiClient.feedback.staff
    .$post({
      json: {
        evaluatedId,
        ticketId,
        feedbackType,
        dislikeReasons,
        feedbackComment,
        hasComplaint,
      },
    })
    .then((r) => r.json());
  if (res.success) {
    return res;
  }
  throw new Error(res.message);
}

export async function submitTicketFeedback({
  ticketId,
  satisfactionRating,
  dislikeReasons,
  feedbackComment,
  hasComplaint,
}: {
  ticketId: string;
  satisfactionRating: number;
  dislikeReasons?: (
    | "irrelevant"
    | "unresolved"
    | "unfriendly"
    | "slow_response"
    | "other"
  )[];
  feedbackComment?: string;
  hasComplaint?: boolean;
}) {
  const res = await apiClient.feedback.ticket
    .$post({
      json: {
        ticketId,
        satisfactionRating,
        dislikeReasons,
        feedbackComment,
        hasComplaint,
      },
    })
    .then((r) => r.json());
  if (res.success) {
    return res;
  }
  throw new Error(res.message);
}

export const technicianFeedbackQueryOptions = (ticketId: string) =>
  queryOptions({
    queryKey: ["getTechnicianFeedback", ticketId],
    queryFn: async () => {
      try {
        const data = await apiClient.feedback.technicians[":ticketId"]
          .$get({ param: { ticketId } })
          .then((r) => r.json());
        return data;
      } catch (error) {
        console.error("Failed to fetch technician feedback:", error);
        return {
          success: false,
          message: "Failed to fetch technician feedback",
          data: [],
        };
      }
    },
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: 3,
    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000),
  });

// 收藏对话到知识库
export async function collectFavoritedKnowledge({
  ticketId,
  messageIds,
  favoritedBy,
}: {
  ticketId: string;
  messageIds?: number[];
  favoritedBy: number;
}) {
  const response = await apiClient.kb.favorited.$post({
    json: { ticketId, messageIds, favoritedBy },
  });
  const res = await response.json();
  return res;
}

// Re-export analytics query options from analytics-query.ts
export {
  ticketStatusAnalysisQueryOptions,
  ticketTrendsQueryOptions,
  moduleAnalysisQueryOptions,
  hotIssuesQueryOptions,
  ratingAnalysisQueryOptions,
  knowledgeHitsQueryOptions,
} from "./analytics-query";

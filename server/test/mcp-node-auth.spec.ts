import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  clearAllUserSealosKubeconfigs,
  getUserSealosKubeconfig,
  setUserSealosKubeconfig,
} from "../utils/sealos-kubeconfig-session.ts";

const originalDb = global.db;
const originalEnv = global.customEnv;
const originalFetch = globalThis.fetch;

function makeTicketDbStub() {
  const rows = [{ zone: "bja", namespace: "ns-alice", customerId: 42 }];
  const limit = async () => rows;
  const where = () => ({ limit });
  const from = () => ({ where });
  const select = () => ({ from });
  return { select };
}

global.db = makeTicketDbStub() as any;
global.customEnv = {
  ...(originalEnv ?? {}),
  TARGET_PLATFORM: "sealos",
} as any;

const { mcpNode } = await import("../utils/kb/workflow-node/mcp-node.ts");

function makeJwtKubeconfig(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "alice", exp: expSeconds })).toString("base64url");
  return [
    "apiVersion: v1",
    "kind: Config",
    "current-context: default",
    "contexts:",
    "- name: default",
    "  context:",
    "    user: alice",
    "users:",
    "- name: alice",
    "  user:",
    `    token: ${header}.${payload}.sig`,
  ].join("\n");
}

describe("mcpNode Sealos 401 and expired kubeconfig handling", () => {
  beforeEach(() => {
    clearAllUserSealosKubeconfigs();
    global.db = makeTicketDbStub() as any;
    global.customEnv = {
      ...(originalEnv ?? {}),
      TARGET_PLATFORM: "sealos",
    } as any;
  });

  afterEach(() => {
    clearAllUserSealosKubeconfigs();
    global.db = originalDb;
    global.customEnv = originalEnv;
    globalThis.fetch = originalFetch;
  });

  const baseState = {
    messages: [],
    currentTicket: {
      id: "ticket-1",
      title: "Pod crash",
      module: "k8s",
    },
    retrievedContext: [],
    variables: {},
  } as any;

  const baseConfig = {
    enabled: true,
    baseUrl: "https://mcp.example.test",
    selectedApiId: "inspect",
    enableAiSelection: false,
    apis: [{ id: "inspect", name: "Inspect", method: "POST" as const, path: "/inspect" }],
  };

  test("returns SEALOS_KUBECONFIG_EXPIRED_OR_MISSING without calling fetch when kubeconfig is missing/expired", async () => {
    const fetchSpy = mock();
    globalThis.fetch = fetchSpy as any;

    const out = await mcpNode(baseState, baseConfig);
    const mcp = (out.variables as any)?.mcp;

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mcp).toMatchObject({
      status: "error",
      errorCode: "SEALOS_KUBECONFIG_EXPIRED_OR_MISSING",
      requiresSessionRefresh: true,
      sealosRuntime: true,
    });
    expect(String(mcp.reason)).toContain("refresh or reopen");
  });

  test("invalidates cached kubeconfig on HTTP 401 and instructs client session refresh", async () => {
    const futureExpSec = Math.floor((Date.now() + 3600_000) / 1000);
    const kc = makeJwtKubeconfig(futureExpSec);
    setUserSealosKubeconfig(42, "bja", kc);

    const fetchSpy = mock(
      async () =>
        new Response("kubeconfig unauthorized", {
          status: 401,
          statusText: "Unauthorized",
        }),
    );
    globalThis.fetch = fetchSpy as any;

    const out = await mcpNode(baseState, baseConfig);
    const mcp = (out.variables as any)?.mcp;

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getUserSealosKubeconfig(42, "bja")).toBeNull();
    expect(mcp).toMatchObject({
      status: "error",
      errorCode: "SEALOS_KUBECONFIG_EXPIRED",
      requiresSessionRefresh: true,
      sealosRuntime: true,
    });
    expect(String(mcp.reason)).toContain("401");
    expect(String(mcp.reason)).toContain("refresh/reopen");
  });
});

import { WS_TOKEN_EXPIRY_TIME } from "@/utils/const.ts";

export const SEALOS_KUBECONFIG_EXPIRY_SKEW_MS = 30_000;
export const SEALOS_KUBECONFIG_EXPIRED_WS_ERROR = "Sealos kubeconfig expired";

type UserSealosKubeconfigBinding = {
  kubeconfig: string;
  updatedAt: number;
  absoluteExpiresAt: number | null;
};

const userSealosKubeconfigMap = new Map<
  number,
  Map<string, UserSealosKubeconfigBinding>
>();

function parseYamlScalar(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    const endIdx = trimmed.indexOf('"', 1);
    return endIdx > 0
      ? trimmed.slice(1, endIdx).trim()
      : trimmed.slice(1).trim();
  }
  if (trimmed.startsWith("'")) {
    const endIdx = trimmed.indexOf("'", 1);
    return endIdx > 0
      ? trimmed.slice(1, endIdx).trim()
      : trimmed.slice(1).trim();
  }
  const commentIdx = trimmed.search(/\s+#/);
  const withoutComment = commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed;
  return withoutComment.trim();
}

function extractActiveTokenFromJsonKubeconfig(kubeconfig: string): string | null {
  try {
    const parsed = JSON.parse(kubeconfig) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const contexts = Array.isArray(parsed.contexts) ? parsed.contexts : [];
    const users = Array.isArray(parsed.users) ? parsed.users : [];
    const currentContext =
      typeof parsed["current-context"] === "string"
        ? parsed["current-context"].trim()
        : "";

    let targetUserName = "";
    if (currentContext) {
      for (const entry of contexts) {
        if (entry && typeof entry === "object" && (entry as any).name === currentContext) {
          const ctx = (entry as any).context;
          if (ctx && typeof ctx.user === "string") {
            targetUserName = ctx.user.trim();
          }
          break;
        }
      }
    }

    if (targetUserName) {
      for (const entry of users) {
        if (entry && typeof entry === "object" && (entry as any).name === targetUserName) {
          const token = (entry as any).user?.token;
          return typeof token === "string" && token.trim() ? token.trim() : null;
        }
      }
    }

    for (const entry of users) {
      if (entry && typeof entry === "object") {
        const token = (entry as any).user?.token;
        if (typeof token === "string" && token.trim()) {
          return token.trim();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function extractActiveTokenFromKubeconfig(kubeconfig: string): string | null {
  if (!kubeconfig || typeof kubeconfig !== "string") {
    return null;
  }
  const trimmed = kubeconfig.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    const jsonToken = extractActiveTokenFromJsonKubeconfig(trimmed);
    if (jsonToken !== null) {
      return jsonToken;
    }
  }

  let section: "none" | "contexts" | "users" | "other" = "none";
  let currentContextName = "";
  const contextUsers = new Map<string, string>();
  const seenUsers = new Set<string>();
  const userTokens = new Map<string, string>();

  let curCtxName = "";
  let curCtxUser = "";
  let curUserName = "";
  let curUserToken = "";
  let firstToken: string | null = null;

  const flushContext = () => {
    if (curCtxName && curCtxUser) {
      contextUsers.set(curCtxName, curCtxUser);
    }
    curCtxName = "";
    curCtxUser = "";
  };

  const flushUser = () => {
    if (curUserName) {
      seenUsers.add(curUserName);
      if (curUserToken) {
        userTokens.set(curUserName, curUserToken);
      }
    }
    curUserName = "";
    curUserToken = "";
  };

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0 && !trimmedLine.startsWith("-")) {
      flushContext();
      flushUser();
      const topMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmedLine);
      if (!topMatch) {
        section = "other";
        continue;
      }
      const key = topMatch[1];
      const val = parseYamlScalar(topMatch[2] ?? "");
      if (key === "current-context") {
        currentContextName = val;
        section = "none";
      } else if (key === "contexts") {
        section = "contexts";
      } else if (key === "users") {
        section = "users";
      } else {
        section = "other";
      }
      continue;
    }

    const isListStart = /^-\s*(.*)$/.exec(trimmedLine);
    const body = isListStart ? isListStart[1] ?? "" : trimmedLine;

    if (section === "contexts") {
      if (isListStart) {
        flushContext();
      }
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(body);
      if (kv) {
        const key = kv[1];
        const val = parseYamlScalar(kv[2] ?? "");
        if (key === "name" && val) {
          curCtxName = val;
        } else if (key === "user" && val) {
          curCtxUser = val;
        }
      }
    } else if (section === "users") {
      if (isListStart) {
        flushUser();
      }
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(body);
      if (kv) {
        const key = kv[1];
        const val = parseYamlScalar(kv[2] ?? "");
        if (key === "name" && val) {
          curUserName = val;
        } else if (key === "token" && val) {
          curUserToken = val;
          if (!firstToken) {
            firstToken = val;
          }
        }
      }
    }
  }

  flushContext();
  flushUser();

  const targetUser = currentContextName ? contextUsers.get(currentContextName) : undefined;
  if (targetUser && seenUsers.has(targetUser)) {
    return userTokens.get(targetUser) ?? null;
  }

  return firstToken;
}

export function extractKubeconfigTokenExpiryMs(kubeconfig: string): number | null {
  const token = extractActiveTokenFromKubeconfig(kubeconfig);
  if (!token) return null;

  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }

  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(decoded) as { exp?: unknown };
    if (
      typeof payload?.exp === "number" &&
      Number.isFinite(payload.exp) &&
      payload.exp > 0
    ) {
      return payload.exp * 1000;
    }
    return null;
  } catch {
    return null;
  }
}

function isBindingExpired(binding: UserSealosKubeconfigBinding, nowMs = Date.now()): boolean {
  if (nowMs - binding.updatedAt > WS_TOKEN_EXPIRY_TIME) {
    return true;
  }
  if (binding.absoluteExpiresAt !== null && nowMs >= binding.absoluteExpiresAt) {
    return true;
  }
  return false;
}

function deleteAreaBinding(
  userId: number,
  area: string,
  areaBindings: Map<string, UserSealosKubeconfigBinding>,
) {
  areaBindings.delete(area);
  if (areaBindings.size === 0) {
    userSealosKubeconfigMap.delete(userId);
  }
}

export function setUserSealosKubeconfig(
  userId: number,
  area: string,
  kubeconfig: string,
  nowMs = Date.now(),
): boolean {
  const tokenExpMs = extractKubeconfigTokenExpiryMs(kubeconfig);
  const absoluteExpiresAt =
    tokenExpMs !== null ? tokenExpMs - SEALOS_KUBECONFIG_EXPIRY_SKEW_MS : null;

  if (absoluteExpiresAt !== null && nowMs >= absoluteExpiresAt) {
    const existing = userSealosKubeconfigMap.get(userId);
    if (existing) {
      deleteAreaBinding(userId, area, existing);
    }
    return false;
  }

  let areaBindings = userSealosKubeconfigMap.get(userId);
  if (!areaBindings) {
    areaBindings = new Map<string, UserSealosKubeconfigBinding>();
    userSealosKubeconfigMap.set(userId, areaBindings);
  }

  areaBindings.set(area, {
    kubeconfig,
    updatedAt: nowMs,
    absoluteExpiresAt,
  });
  return true;
}

export function getUserSealosKubeconfig(
  userId: number,
  area: string,
  nowMs = Date.now(),
): string | null {
  const areaBindings = userSealosKubeconfigMap.get(userId);
  if (!areaBindings) return null;

  const current = areaBindings.get(area);
  if (!current) return null;

  if (isBindingExpired(current, nowMs)) {
    deleteAreaBinding(userId, area, areaBindings);
    return null;
  }

  return current.kubeconfig;
}

export function touchUserSealosKubeconfig(
  userId: number,
  area: string,
  nowMs = Date.now(),
): boolean {
  const areaBindings = userSealosKubeconfigMap.get(userId);
  if (!areaBindings) return false;

  const current = areaBindings.get(area);
  if (!current) return false;

  if (isBindingExpired(current, nowMs)) {
    deleteAreaBinding(userId, area, areaBindings);
    return false;
  }

  current.updatedAt = nowMs;
  return true;
}

export function invalidateUserSealosKubeconfig(
  userId: number,
  area: string,
  expectedKubeconfig?: string,
): boolean {
  const areaBindings = userSealosKubeconfigMap.get(userId);
  if (!areaBindings) return false;

  const current = areaBindings.get(area);
  if (!current) return false;

  if (expectedKubeconfig !== undefined && current.kubeconfig !== expectedKubeconfig) {
    return false;
  }

  deleteAreaBinding(userId, area, areaBindings);
  return true;
}

export function getUserSealosKubeconfigExpiresAt(
  userId: number,
  area: string,
  nowMs = Date.now(),
): number | null {
  const areaBindings = userSealosKubeconfigMap.get(userId);
  if (!areaBindings) return null;

  const current = areaBindings.get(area);
  if (!current) return null;

  if (isBindingExpired(current, nowMs)) {
    deleteAreaBinding(userId, area, areaBindings);
    return null;
  }

  const slidingExpiresAt = current.updatedAt + WS_TOKEN_EXPIRY_TIME;
  return current.absoluteExpiresAt !== null
    ? Math.min(slidingExpiresAt, current.absoluteExpiresAt)
    : slidingExpiresAt;
}

export function clearAllUserSealosKubeconfigs(): void {
  userSealosKubeconfigMap.clear();
}

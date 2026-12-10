import yaml from "js-yaml";
import { WS_TOKEN_EXPIRY_TIME } from "@/utils/const.ts";

export const SEALOS_KUBECONFIG_EXPIRY_SKEW_MS = 30_000;
export const SEALOS_KUBECONFIG_EXPIRED_WS_ERROR = "Sealos kubeconfig expired";
export const SEALOS_KUBECONFIG_REFRESH_PENDING_WINDOW_MS = 10_000;
export const SEALOS_KUBECONFIG_REFRESH_WAIT_MS = 4_000;

type UserSealosKubeconfigBinding = {
  kubeconfig: string;
  updatedAt: number;
  absoluteExpiresAt: number | null;
};

type RefreshWaiter = {
  resolve: (kubeconfig: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
};

const userSealosKubeconfigMap = new Map<
  number,
  Map<string, UserSealosKubeconfigBinding>
>();

const pendingRefreshUntilMap = new Map<string, number>();
const refreshWaitersMap = new Map<string, Set<RefreshWaiter>>();

function makeBindingKey(userId: number, area: string): string {
  return `${userId}:${area}`;
}

function resolvePendingRefreshWaiters(
  userId: number,
  area: string,
  kubeconfig: string | null,
): void {
  const key = makeBindingKey(userId, area);
  pendingRefreshUntilMap.delete(key);
  const waiters = refreshWaitersMap.get(key);
  if (!waiters) return;
  refreshWaitersMap.delete(key);
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(kubeconfig);
  }
}

export function markUserSealosKubeconfigRefreshPending(
  userId: number,
  area: string,
  windowMs = SEALOS_KUBECONFIG_REFRESH_PENDING_WINDOW_MS,
  nowMs = Date.now(),
): void {
  const key = makeBindingKey(userId, area);
  pendingRefreshUntilMap.set(key, nowMs + Math.max(0, windowMs));
}

export function isUserSealosKubeconfigRefreshPending(
  userId: number,
  area: string,
  nowMs = Date.now(),
): boolean {
  const key = makeBindingKey(userId, area);
  const until = pendingRefreshUntilMap.get(key);
  if (until === undefined) return false;
  if (nowMs >= until) {
    pendingRefreshUntilMap.delete(key);
    return false;
  }
  return true;
}

export function waitForUserSealosKubeconfigRefresh(
  userId: number,
  area: string,
  timeoutMs = SEALOS_KUBECONFIG_REFRESH_WAIT_MS,
): Promise<string | null> {
  const existing = getUserSealosKubeconfig(userId, area);
  if (existing) {
    return Promise.resolve(existing);
  }

  if (!isUserSealosKubeconfigRefreshPending(userId, area) || timeoutMs <= 0) {
    return Promise.resolve(null);
  }

  const key = makeBindingKey(userId, area);
  return new Promise<string | null>((resolve) => {
    let waiters = refreshWaitersMap.get(key);
    if (!waiters) {
      waiters = new Set<RefreshWaiter>();
      refreshWaitersMap.set(key, waiters);
    }

    const waiter: RefreshWaiter = {
      resolve,
      timer: setTimeout(() => {
        const currentWaiters = refreshWaitersMap.get(key);
        if (currentWaiters) {
          currentWaiters.delete(waiter);
          if (currentWaiters.size === 0) {
            refreshWaitersMap.delete(key);
            pendingRefreshUntilMap.delete(key);
          }
        }
        resolve(getUserSealosKubeconfig(userId, area));
      }, timeoutMs),
    };

    waiters.add(waiter);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function extractActiveTokenFromKubeconfigObject(
  parsed: Record<string, unknown>,
): string | null {
  const contexts = Array.isArray(parsed.contexts) ? parsed.contexts : [];
  const users = Array.isArray(parsed.users) ? parsed.users : [];
  const currentContext = readTrimmedString(parsed["current-context"]);

  let targetUserName = "";
  if (currentContext) {
    for (const entry of contexts) {
      if (!isRecord(entry)) continue;
      if (readTrimmedString(entry.name) === currentContext) {
        if (isRecord(entry.context)) {
          targetUserName = readTrimmedString(entry.context.user);
        }
        break;
      }
    }
  }

  if (targetUserName) {
    for (const entry of users) {
      if (!isRecord(entry)) continue;
      if (readTrimmedString(entry.name) === targetUserName) {
        const token = isRecord(entry.user)
          ? readTrimmedString(entry.user.token)
          : "";
        return token || null;
      }
    }
  }

  for (const entry of users) {
    if (!isRecord(entry) || !isRecord(entry.user)) continue;
    const token = readTrimmedString(entry.user.token);
    if (token) {
      return token;
    }
  }

  return null;
}

function extractActiveTokenFromKubeconfig(kubeconfig: string): string | null {
  if (!kubeconfig || typeof kubeconfig !== "string") {
    return null;
  }
  const trimmed = kubeconfig.trim();
  if (!trimmed) return null;

  try {
    const parsed = yaml.load(trimmed, { schema: yaml.JSON_SCHEMA });
    if (!isRecord(parsed)) {
      return null;
    }
    return extractActiveTokenFromKubeconfigObject(parsed);
  } catch {
    return null;
  }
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

function isBindingExpired(
  binding: UserSealosKubeconfigBinding,
  nowMs = Date.now(),
): boolean {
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
    const current = existing?.get(area);
    if (
      existing &&
      current &&
      (current.kubeconfig === kubeconfig || isBindingExpired(current, nowMs))
    ) {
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
  resolvePendingRefreshWaiters(userId, area, kubeconfig);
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

  if (
    expectedKubeconfig !== undefined &&
    current.kubeconfig !== expectedKubeconfig
  ) {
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
  pendingRefreshUntilMap.clear();
  for (const waiters of refreshWaitersMap.values()) {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }
  refreshWaitersMap.clear();
}

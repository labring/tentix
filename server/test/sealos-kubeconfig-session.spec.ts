import { afterEach, describe, expect, test } from "bun:test";
import { WS_TOKEN_EXPIRY_TIME } from "../utils/const.ts";
import {
  SEALOS_KUBECONFIG_EXPIRY_SKEW_MS,
  clearAllUserSealosKubeconfigs,
  extractKubeconfigTokenExpiryMs,
  getUserSealosKubeconfig,
  getUserSealosKubeconfigExpiresAt,
  invalidateUserSealosKubeconfig,
  isUserSealosKubeconfigRefreshPending,
  markUserSealosKubeconfigRefreshPending,
  setUserSealosKubeconfig,
  touchUserSealosKubeconfig,
  waitForUserSealosKubeconfigRefresh,
} from "../utils/sealos-kubeconfig-session.ts";

function makeJwtWithExp(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "alice", exp: expSeconds })).toString("base64url");
  return `${header}.${payload}.signature`;
}

function makeYamlKubeconfig(token: string, opts?: { quoted?: boolean; multiUser?: boolean }): string {
  const tokValue = opts?.quoted ? `"${token}" # inline comment` : token;
  if (opts?.multiUser) {
    return [
      "apiVersion: v1",
      "kind: Config",
      "current-context: active-ctx",
      "contexts:",
      "- name: other-ctx",
      "  context:",
      "    user: other-user",
      "- name: active-ctx",
      "  context:",
      "    user: alice",
      "    namespace: ns-alice",
      "users:",
      "- name: other-user",
      "  user:",
      "    token: not-a-jwt",
      "- name: alice",
      "  user:",
      `    token: ${tokValue}`,
    ].join("\n");
  }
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
    `    token: ${tokValue}`,
  ].join("\n");
}

afterEach(() => {
  clearAllUserSealosKubeconfigs();
});

describe("sealos kubeconfig session JWT ceiling", () => {
  test("extracts exp from single-user YAML, multi-user quoted YAML, and JSON kubeconfigs", () => {
    const expSec = 1_800_000_000;
    const jwt = makeJwtWithExp(expSec);

    expect(extractKubeconfigTokenExpiryMs(makeYamlKubeconfig(jwt))).toBe(expSec * 1000);
    expect(
      extractKubeconfigTokenExpiryMs(makeYamlKubeconfig(jwt, { quoted: true, multiUser: true })),
    ).toBe(expSec * 1000);

    const jsonKubeconfig = JSON.stringify({
      "current-context": "ctx-a",
      contexts: [{ name: "ctx-a", context: { user: "alice" } }],
      users: [
        { name: "other", user: { token: "plain-token" } },
        { name: "alice", user: { token: jwt } },
      ],
    });
    expect(extractKubeconfigTokenExpiryMs(jsonKubeconfig)).toBe(expSec * 1000);
  });

  test("extracts exp from quoted YAML keys, folded block scalars, and inline flow YAML", () => {
    const expSec = 1_800_000_000;
    const jwt = makeJwtWithExp(expSec);

    const quotedKeysYaml = [
      '"apiVersion": v1',
      '"kind": Config',
      '"current-context": "active-ctx"',
      '"contexts":',
      '  - "name": "active-ctx"',
      '    "context":',
      '      "user": "alice"',
      '"users":',
      '  - "name": "alice"',
      '    "user":',
      `      'token': "${jwt}"`,
    ].join("\n");
    expect(extractKubeconfigTokenExpiryMs(quotedKeysYaml)).toBe(expSec * 1000);

    const foldedScalarYaml = [
      "apiVersion: v1",
      "kind: Config",
      "current-context: default",
      "contexts:",
      "  - name: default",
      "    context:",
      "      user: alice",
      "users:",
      "  - name: alice",
      "    user:",
      "      token: >-",
      `        ${jwt}`,
    ].join("\n");
    expect(extractKubeconfigTokenExpiryMs(foldedScalarYaml)).toBe(expSec * 1000);

    const flowYaml = `current-context: default\ncontexts: [{ name: default, context: { user: alice } }]\nusers: [{ name: alice, user: { "token": "${jwt}" } }]`;
    expect(extractKubeconfigTokenExpiryMs(flowYaml)).toBe(expSec * 1000);
  });

  test("enforces exp minus 30s ceiling and prevents sliding touch from extending past it", () => {
    const t0 = 1_700_000_000_000;
    const expMs = t0 + 3600_000;
    const kc = makeYamlKubeconfig(makeJwtWithExp(Math.floor(expMs / 1000)));
    const expectedCeiling = expMs - SEALOS_KUBECONFIG_EXPIRY_SKEW_MS;

    expect(setUserSealosKubeconfig(101, "bja", kc, t0)).toBe(true);
    expect(getUserSealosKubeconfigExpiresAt(101, "bja", t0)).toBe(expectedCeiling);

    // Touch repeatedly near the end of the 1h lifetime; absolute ceiling must not shift.
    const almostExpired = expectedCeiling - 10_000;
    expect(touchUserSealosKubeconfig(101, "bja", almostExpired)).toBe(true);
    expect(getUserSealosKubeconfig(101, "bja", almostExpired)).toBe(kc);
    expect(getUserSealosKubeconfigExpiresAt(101, "bja", almostExpired)).toBe(expectedCeiling);

    // At/after exp - 30s, even immediately after touching, binding expires and is evicted.
    expect(touchUserSealosKubeconfig(101, "bja", expectedCeiling)).toBe(false);
    expect(getUserSealosKubeconfig(101, "bja", expectedCeiling)).toBeNull();
  });

  test("rejects already-expired kubeconfigs without evicting a newer valid binding from another window", () => {
    const t0 = 1_700_000_000_000;
    const freshKc = makeYamlKubeconfig(makeJwtWithExp(Math.floor((t0 + 3600_000) / 1000)));
    const expiredKc = makeYamlKubeconfig(makeJwtWithExp(Math.floor((t0 + 10_000) / 1000)));

    expect(setUserSealosKubeconfig(102, "bja", freshKc, t0)).toBe(true);
    expect(setUserSealosKubeconfig(102, "bja", expiredKc, t0)).toBe(false);
    // Must keep the still-valid credential from the newer window.
    expect(getUserSealosKubeconfig(102, "bja", t0)).toBe(freshKc);

    // Once the cached credential itself expires, submitting an expired input evicts it.
    const afterFreshExpires = t0 + 3600_000;
    expect(setUserSealosKubeconfig(102, "bja", expiredKc, afterFreshExpires)).toBe(false);
    expect(getUserSealosKubeconfig(102, "bja", afterFreshExpires)).toBeNull();
  });

  test("preserves 12h sliding window for non-JWT / client-cert legacy kubeconfigs", () => {
    const t0 = 1_700_000_000_000;
    const legacyKc = [
      "apiVersion: v1",
      "kind: Config",
      "users:",
      "- name: legacy",
      "  user:",
      "    client-certificate-data: Y2VydA==",
      "    client-key-data: a2V5",
    ].join("\n");

    expect(extractKubeconfigTokenExpiryMs(legacyKc)).toBeNull();
    expect(setUserSealosKubeconfig(103, "hzh", legacyKc, t0)).toBe(true);
    expect(getUserSealosKubeconfigExpiresAt(103, "hzh", t0)).toBe(t0 + WS_TOKEN_EXPIRY_TIME);

    const tTouch = t0 + 1800_000;
    expect(touchUserSealosKubeconfig(103, "hzh", tTouch)).toBe(true);
    expect(getUserSealosKubeconfigExpiresAt(103, "hzh", tTouch)).toBe(tTouch + WS_TOKEN_EXPIRY_TIME);
    expect(getUserSealosKubeconfig(103, "hzh", tTouch + WS_TOKEN_EXPIRY_TIME + 1)).toBeNull();
  });

  test("invalidateUserSealosKubeconfig checks expectedKubeconfig to avoid racing with refreshed credentials", () => {
    const t0 = 1_700_000_000_000;
    const oldKc = makeYamlKubeconfig(makeJwtWithExp(Math.floor((t0 + 3600_000) / 1000)));
    const newKc = makeYamlKubeconfig(makeJwtWithExp(Math.floor((t0 + 7200_000) / 1000)));

    setUserSealosKubeconfig(104, "bja", oldKc, t0);
    setUserSealosKubeconfig(104, "bja", newKc, t0 + 1000);

    // Passing stale expectedKubeconfig must NOT wipe out the newer credential.
    expect(invalidateUserSealosKubeconfig(104, "bja", oldKc)).toBe(false);
    expect(getUserSealosKubeconfig(104, "bja", t0 + 1000)).toBe(newKc);

    // Matching expectedKubeconfig evicts cleanly.
    expect(invalidateUserSealosKubeconfig(104, "bja", newKc)).toBe(true);
    expect(getUserSealosKubeconfig(104, "bja", t0 + 1000)).toBeNull();
  });

  test("waitForUserSealosKubeconfigRefresh wakes up when a fresh credential is stored", async () => {
    const futureExpSec = Math.floor((Date.now() + 3600_000) / 1000);
    const freshKc = makeYamlKubeconfig(makeJwtWithExp(futureExpSec));

    markUserSealosKubeconfigRefreshPending(105, "bja", 5_000);
    expect(isUserSealosKubeconfigRefreshPending(105, "bja")).toBe(true);

    const waitPromise = waitForUserSealosKubeconfigRefresh(105, "bja", 1_000);
    setTimeout(() => {
      setUserSealosKubeconfig(105, "bja", freshKc);
    }, 20);

    await expect(waitPromise).resolves.toBe(freshKc);
    expect(isUserSealosKubeconfigRefreshPending(105, "bja")).toBe(false);
  });

  test("waitForUserSealosKubeconfigRefresh returns null on timeout without refresh and clears pending flag", async () => {
    markUserSealosKubeconfigRefreshPending(106, "bja", 5_000);
    const result = await waitForUserSealosKubeconfigRefresh(106, "bja", 30);
    expect(result).toBeNull();
    expect(isUserSealosKubeconfigRefreshPending(106, "bja")).toBe(false);
  });
});

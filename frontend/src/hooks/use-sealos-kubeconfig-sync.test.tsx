import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import {
  useSealosKubeconfigSync,
  type UseSealosKubeconfigSyncOptions,
} from "./use-sealos-kubeconfig-sync";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useSealosKubeconfigSync", () => {
  test("backfills kubeconfig when initially absent and later obtained on focus", async () => {
    const syncWsToken = vi.fn(async ({ onSealosKubeconfigSynced, getSealosCredentials }) => {
      const creds = await getSealosCredentials?.();
      onSealosKubeconfigSynced?.(creds?.kubeconfig ?? null, true);
      return {
        token: "ws-token-2",
        expiresIn: 3600,
        sealosKubeconfigUpdated: true,
      };
    });

    const baseProps: UseSealosKubeconfigSyncOptions = {
      isSealos: true,
      isInitialized: true,
      isInitialWsTokenSettled: true,
      sealosToken: "sealos-token-1",
      sealosKubeconfig: null,
      sealosSessionRevision: 1,
      userId: "42",
      refreshSealosSession: vi.fn(async () => null),
      syncWsToken,
    };

    function Harness(props: UseSealosKubeconfigSyncOptions) {
      useSealosKubeconfigSync(props);
      return null;
    }

    const { rerender } = render(<Harness {...baseProps} />);
    expect(syncWsToken).not.toHaveBeenCalled();

    // Window regains focus and receives kubeconfig for the first time
    rerender(
      <Harness
        {...baseProps}
        sealosKubeconfig="kc-first"
        sealosSessionRevision={2}
      />,
    );

    await waitFor(() => expect(syncWsToken).toHaveBeenCalledTimes(1));

    // Subsequent focus returning the already-confirmed kubeconfig does not re-sync
    rerender(
      <Harness
        {...baseProps}
        sealosKubeconfig="kc-first"
        sealosSessionRevision={3}
      />,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(syncWsToken).toHaveBeenCalledTimes(1);
  });

  test("retries syncing the same kubeconfig after a network failure or server rejection", async () => {
    let attempt = 0;
    const syncWsToken = vi.fn(async ({ onSealosKubeconfigSynced, getSealosCredentials }) => {
      attempt += 1;
      const creds = await getSealosCredentials?.();
      if (attempt === 1) {
        throw new Error("temporary network error");
      }
      if (attempt === 2) {
        onSealosKubeconfigSynced?.(creds?.kubeconfig ?? null, false);
        return {
          token: "ws-token-chat-only",
          expiresIn: 3600,
          sealosKubeconfigUpdated: false,
        };
      }
      onSealosKubeconfigSynced?.(creds?.kubeconfig ?? null, true);
      return {
        token: "ws-token-ok",
        expiresIn: 3600,
        sealosKubeconfigUpdated: true,
      };
    });

    const baseProps: UseSealosKubeconfigSyncOptions = {
      isSealos: true,
      isInitialized: true,
      isInitialWsTokenSettled: true,
      sealosToken: "sealos-token-1",
      sealosKubeconfig: "kc-same",
      sealosSessionRevision: 1,
      userId: "42",
      refreshSealosSession: vi.fn(async () => null),
      syncWsToken,
    };

    function Harness(props: UseSealosKubeconfigSyncOptions) {
      useSealosKubeconfigSync(props);
      return null;
    }

    const { rerender } = render(<Harness {...baseProps} />);
    await waitFor(() => expect(syncWsToken).toHaveBeenCalledTimes(1));

    // Retry #2 after network error with the exact same kubeconfig string
    rerender(<Harness {...baseProps} sealosSessionRevision={2} />);
    await waitFor(() => expect(syncWsToken).toHaveBeenCalledTimes(2));

    // Retry #3 after server returned sealosKubeconfigUpdated: false
    rerender(<Harness {...baseProps} sealosSessionRevision={3} />);
    await waitFor(() => expect(syncWsToken).toHaveBeenCalledTimes(3));

    // Confirmed on attempt #3 -> rev 4 with same kubeconfig should NOT re-sync
    rerender(<Harness {...baseProps} sealosSessionRevision={4} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(syncWsToken).toHaveBeenCalledTimes(3);
  });

  test("refreshConnectionAuth propagates sealosKubeconfigUpdated=false when server rejects expired kubeconfig", async () => {
    const syncWsToken = vi.fn(async () => ({
      token: "ws-token-chat-only",
      expiresIn: 3600,
      sealosKubeconfigUpdated: false,
    }));

    let latestApi!: ReturnType<typeof useSealosKubeconfigSync>;
    function Harness() {
      latestApi = useSealosKubeconfigSync({
        isSealos: true,
        isInitialized: true,
        isInitialWsTokenSettled: false,
        sealosToken: "sealos-token-1",
        sealosKubeconfig: "kc-expired",
        sealosSessionRevision: 1,
        userId: "42",
        refreshSealosSession: vi.fn(async () => ({
          sealosToken: "sealos-token-1",
          sealosKubeconfig: "kc-expired",
        })),
        syncWsToken,
      });
      return null;
    }

    render(<Harness />);
    const refreshed = await latestApi.refreshConnectionAuth();

    expect(refreshed).toEqual({
      token: "ws-token-chat-only",
      sealosKubeconfigUpdated: false,
    });
  });
});

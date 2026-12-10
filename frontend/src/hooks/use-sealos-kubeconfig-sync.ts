import { useCallback, useEffect, useRef } from "react";
import { fetchWsToken, type WsTokenResponse } from "@lib/query";
import type { RefreshedConnectionAuth } from "./use-ticket-websocket";

type RefreshSealosSessionResult = {
  sealosToken: string | null;
  sealosKubeconfig: string | null;
} | null;

export interface UseSealosKubeconfigSyncOptions {
  isSealos: boolean;
  isInitialized: boolean;
  isInitialWsTokenSettled: boolean;
  sealosToken: string | null;
  sealosKubeconfig: string | null;
  sealosSessionRevision: number;
  userId?: string;
  refreshSealosSession: () => Promise<RefreshSealosSessionResult>;
  syncWsToken?: typeof fetchWsToken;
}

export function useSealosKubeconfigSync({
  isSealos,
  isInitialized,
  isInitialWsTokenSettled,
  sealosToken,
  sealosKubeconfig,
  sealosSessionRevision,
  userId,
  refreshSealosSession,
  syncWsToken = fetchWsToken,
}: UseSealosKubeconfigSyncOptions) {
  const confirmedKubeconfigRef = useRef<string | null>(null);
  const inFlightKubeconfigRef = useRef<string | null>(null);
  const isRefreshInFlightRef = useRef(false);
  const lastAttemptedKeyRef = useRef<string | null>(null);
  const syncEpochRef = useRef(0);
  const revisionRef = useRef(sealosSessionRevision);
  revisionRef.current = sealosSessionRevision;

  const recordKubeconfigSyncResult = useCallback(
    (kubeconfig: string | null, updated: boolean, requestEpoch?: number) => {
      if (
        requestEpoch !== undefined &&
        requestEpoch !== syncEpochRef.current
      ) {
        return;
      }
      if (kubeconfig) {
        lastAttemptedKeyRef.current = `${revisionRef.current}:${kubeconfig}`;
      }
      if (updated && kubeconfig) {
        confirmedKubeconfigRef.current = kubeconfig;
      }
    },
    [],
  );

  const handleSealosKubeconfigSynced = useCallback(
    (kubeconfig: string | null, updated: boolean) => {
      recordKubeconfigSyncResult(kubeconfig, updated);
    },
    [recordKubeconfigSyncResult],
  );

  const getSealosCredentialsForWsToken = useCallback(async () => {
    const latest = await refreshSealosSession();
    if (latest) {
      return latest.sealosToken
        ? {
            token: latest.sealosToken,
            kubeconfig: latest.sealosKubeconfig,
          }
        : null;
    }
    if (sealosToken) {
      return { token: sealosToken, kubeconfig: sealosKubeconfig };
    }
    return null;
  }, [refreshSealosSession, sealosKubeconfig, sealosToken]);

  useEffect(() => {
    if (
      !isSealos ||
      !isInitialized ||
      !isInitialWsTokenSettled ||
      !sealosKubeconfig ||
      !sealosToken ||
      isRefreshInFlightRef.current
    ) {
      return;
    }

    if (confirmedKubeconfigRef.current === sealosKubeconfig) {
      return;
    }

    const attemptKey = `${sealosSessionRevision}:${sealosKubeconfig}`;
    if (
      inFlightKubeconfigRef.current === sealosKubeconfig ||
      lastAttemptedKeyRef.current === attemptKey
    ) {
      return;
    }

    const requestEpoch = ++syncEpochRef.current;
    lastAttemptedKeyRef.current = attemptKey;
    inFlightKubeconfigRef.current = sealosKubeconfig;

    void syncWsToken({
      testUserId: userId,
      getSealosCredentials: async () => ({
        token: sealosToken,
        kubeconfig: sealosKubeconfig,
      }),
      onSealosKubeconfigSynced: (kubeconfig, updated) => {
        recordKubeconfigSyncResult(kubeconfig, updated, requestEpoch);
      },
    })
      .catch(() => {
        // Keep confirmedKubeconfigRef unchanged so a subsequent focus/refresh retries.
      })
      .finally(() => {
        if (inFlightKubeconfigRef.current === sealosKubeconfig) {
          inFlightKubeconfigRef.current = null;
        }
      });
  }, [
    isInitialWsTokenSettled,
    isInitialized,
    isSealos,
    recordKubeconfigSyncResult,
    sealosKubeconfig,
    sealosSessionRevision,
    sealosToken,
    syncWsToken,
    userId,
  ]);

  const refreshConnectionAuth = useCallback(async (): Promise<RefreshedConnectionAuth> => {
    const requestEpoch = ++syncEpochRef.current;
    isRefreshInFlightRef.current = true;
    try {
      const nextWsToken: WsTokenResponse = await syncWsToken({
        testUserId: userId,
        getSealosCredentials: isSealos
          ? getSealosCredentialsForWsToken
          : undefined,
        onSealosKubeconfigSynced: isSealos
          ? (kubeconfig, updated) => {
              recordKubeconfigSyncResult(kubeconfig, updated, requestEpoch);
            }
          : undefined,
      });

      return {
        token: nextWsToken.token,
        ...(isSealos
          ? {
              sealosKubeconfigUpdated:
                nextWsToken.sealosKubeconfigUpdated === true,
            }
          : {}),
      };
    } finally {
      isRefreshInFlightRef.current = false;
    }
  }, [
    getSealosCredentialsForWsToken,
    isSealos,
    recordKubeconfigSyncResult,
    syncWsToken,
    userId,
  ]);

  return {
    getSealosCredentialsForWsToken,
    handleSealosKubeconfigSynced,
    refreshConnectionAuth,
  };
}

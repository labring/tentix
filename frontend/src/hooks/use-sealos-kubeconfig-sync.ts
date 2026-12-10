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
  const lastAttemptedKeyRef = useRef<string | null>(null);
  const revisionRef = useRef(sealosSessionRevision);
  revisionRef.current = sealosSessionRevision;

  const handleSealosKubeconfigSynced = useCallback(
    (kubeconfig: string | null, updated: boolean) => {
      if (kubeconfig) {
        lastAttemptedKeyRef.current = `${revisionRef.current}:${kubeconfig}`;
      }
      if (updated && kubeconfig) {
        confirmedKubeconfigRef.current = kubeconfig;
      }
    },
    [],
  );

  const getSealosCredentialsForWsToken = useCallback(async () => {
    const latest = await refreshSealosSession();
    if (latest?.sealosToken && latest.sealosKubeconfig) {
      return {
        token: latest.sealosToken,
        kubeconfig: latest.sealosKubeconfig,
      };
    }
    if (sealosToken && sealosKubeconfig) {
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
      !sealosToken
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

    lastAttemptedKeyRef.current = attemptKey;
    inFlightKubeconfigRef.current = sealosKubeconfig;

    void syncWsToken({
      testUserId: userId,
      getSealosCredentials: async () => ({
        token: sealosToken,
        kubeconfig: sealosKubeconfig,
      }),
      onSealosKubeconfigSynced: handleSealosKubeconfigSynced,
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
    handleSealosKubeconfigSynced,
    isInitialWsTokenSettled,
    isInitialized,
    isSealos,
    sealosKubeconfig,
    sealosSessionRevision,
    sealosToken,
    syncWsToken,
    userId,
  ]);

  const refreshConnectionAuth = useCallback(async (): Promise<RefreshedConnectionAuth> => {
    const nextWsToken: WsTokenResponse = await syncWsToken({
      testUserId: userId,
      getSealosCredentials: isSealos
        ? getSealosCredentialsForWsToken
        : undefined,
      onSealosKubeconfigSynced: isSealos
        ? handleSealosKubeconfigSynced
        : undefined,
    });

    return {
      token: nextWsToken.token,
      ...(isSealos
        ? { sealosKubeconfigUpdated: nextWsToken.sealosKubeconfigUpdated === true }
        : {}),
    };
  }, [
    getSealosCredentialsForWsToken,
    handleSealosKubeconfigSynced,
    isSealos,
    syncWsToken,
    userId,
  ]);

  return {
    getSealosCredentialsForWsToken,
    handleSealosKubeconfigSynced,
    refreshConnectionAuth,
  };
}

import { UserChat } from "@comp/chat/user/index.tsx";
import { SiteHeader } from "@comp/user/header.tsx";
import { TicketDetailsSidebar } from "@comp/user/ticket-details-sidebar";
import { UserTicketSidebar } from "@comp/user/user-ticket-sidebar.tsx";
import { ticketsQueryOptions, wsTokenQueryOptions } from "@lib/query";
import {
  useSessionMembersStore,
  useTicketStore,
  useChatStore,
} from "@store/index.ts";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Sidebar } from "@comp/user/sidebar";
import { PageTransition } from "@comp/page-transition";
import { useAuth } from "src/_provider/auth";
import { useSealos } from "src/_provider/sealos";
import { useSealosKubeconfigSync } from "src/hooks/use-sealos-kubeconfig-sync";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "tentix-ui";
import { useTranslation } from "i18n";

export const Route = createFileRoute("/user/tickets/$id")({
  component: RouteComponent,
});

function RouteComponent() {
  const { id: ticketId } = Route.useParams();
  const { t } = useTranslation();
  const { user } = useAuth();
  const {
    isSealos,
    isInitialized,
    sealosToken,
    sealosArea,
    sealosKubeconfig,
    sealosSessionRevision,
    refreshSealosSession,
  } = useSealos();
  const { setTicket } = useTicketStore();
  const { setSessionMembers } = useSessionMembersStore();
  const { setCurrentTicketId, clearMessages } = useChatStore();
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isDetailsOpen, setIsDetailsOpen] = useState(false);
  const [isInitialWsTokenSettled, setIsInitialWsTokenSettled] = useState(false);

  const {
    getSealosCredentialsForWsToken,
    handleSealosKubeconfigSynced,
    refreshConnectionAuth,
  } = useSealosKubeconfigSync({
    isSealos,
    isInitialized,
    isInitialWsTokenSettled,
    sealosToken,
    sealosKubeconfig,
    sealosSessionRevision,
    userId: user?.id?.toString(),
    refreshSealosSession,
  });

  const {
    data: wsToken,
    isLoading: isWsTokenLoading,
    isFetched: isWsTokenFetched,
  } = useQuery({
    ...wsTokenQueryOptions({
      testUserId: user?.id?.toString(),
      ticketId,
      sealosArea: isSealos ? sealosArea : null,
      getSealosCredentials: isSealos
        ? getSealosCredentialsForWsToken
        : undefined,
      onSealosKubeconfigSynced: isSealos
        ? handleSealosKubeconfigSynced
        : undefined,
    }),
    enabled: !!user && (!isSealos || isInitialized),
  });

  useEffect(() => {
    setIsInitialWsTokenSettled(isWsTokenFetched);
  }, [isWsTokenFetched]);
  // 在组件中获取当前 ticket 数据，这样可以响应 invalidateQueries
  // 数据立即过期，每次组件挂载时重新获取 ,窗口聚焦时重新获取
  const { data: ticket, isLoading: isTicketLoading } = useQuery(
    ticketsQueryOptions(ticketId),
  );

  // 设置 ticket 和 sessionMembers
  useEffect(() => {
    if (ticket) {
      setTicket(ticket);
      setSessionMembers(ticket);
    }
  }, [ticket, setTicket, setSessionMembers]);

  // 当前 ticket 数据可用后，同步当前 room id
  useEffect(() => {
    if (ticket) {
      setCurrentTicketId(ticket.id);
    }
  }, [ticket, setCurrentTicketId]);

  // 路由切换时的清理
  useEffect(() => {
    return () => {
      // 当路由组件卸载时，清理全局状态
      setTicket(null);
      setSessionMembers(null);
      setCurrentTicketId(null);
      clearMessages();
    };
  }, [
    ticketId,
    setTicket,
    setSessionMembers,
    setCurrentTicketId,
    clearMessages,
  ]); // 依赖 ticketId，确保路由切换时触发

  return (
    <PageTransition
      isLoading={isTicketLoading || isWsTokenLoading || !ticket || !wsToken}
    >
      {ticket && wsToken && (
        <div className="flex h-screen w-full transition-all duration-300 ease-in-out">
          <Sidebar />
          <UserTicketSidebar
            currentTicketId={ticket.id}
            isCollapsed={isSidebarCollapsed}
            isTicketLoading={isTicketLoading}
          />
          <div className="@container/main flex flex-1 min-w-0">
            <div className="flex flex-col h-full w-full md:w-[66%] xl:w-[74%] min-w-0">
              <div className="flex-shrink-0">
                <SiteHeader
                  title={ticket.title}
                  sidebarVisible={!isSidebarCollapsed}
                  toggleSidebar={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
                  ticket={ticket}
                  onOpenDetails={() => setIsDetailsOpen(true)}
                />
              </div>
              <UserChat
                ticket={ticket}
                token={wsToken.token}
                refreshConnectionAuth={refreshConnectionAuth}
                key={ticketId}
                isTicketLoading={isTicketLoading}
              />
            </div>
            <div className="hidden md:flex flex-col h-full w-[34%] xl:w-[26%]">
              <TicketDetailsSidebar ticket={ticket} />
            </div>
            <Sheet open={isDetailsOpen} onOpenChange={setIsDetailsOpen}>
              <SheetContent className="w-[92vw] p-0 sm:max-w-md">
                <SheetHeader className="sr-only">
                  <SheetTitle>{t("info")}</SheetTitle>
                </SheetHeader>
                <TicketDetailsSidebar ticket={ticket} />
              </SheetContent>
            </Sheet>
          </div>
        </div>
      )}
    </PageTransition>
  );
}

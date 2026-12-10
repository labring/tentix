import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("tentix-ui", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("../store", () => ({
  useChatStore: () => ({
    addMessage: vi.fn(),
    handleSentMessage: vi.fn(),
    updateWithdrawMessage: vi.fn(),
    sendNewMessage: vi.fn(),
    readMessage: vi.fn(),
    setWithdrawMessageFunc: vi.fn(),
  }),
}));

vi.mock("i18n", () => ({
  default: { t: (key: string) => key },
}));

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.OPEN;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  toastMock.mockReset();
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useTicketWebSocket Sealos kubeconfig expired handling", () => {
  test("shows destructive toast when silent refresh fails with an exception", async () => {
    const { useTicketWebSocket } = await import("./use-ticket-websocket");
    const refreshConnectionAuth = vi.fn(async () => {
      throw new Error("network down");
    });

    function Probe() {
      useTicketWebSocket({
        ticketId: "ticket-123456",
        token: "initial-ws-token",
        refreshConnectionAuth,
        userId: 42,
        onUserTyping: vi.fn(),
      });
      return null;
    }

    render(<Probe />);
    const ws = FakeWebSocket.instances[0];
    expect(ws).toBeDefined();

    ws!.emitMessage({
      type: "error",
      error: "Sealos kubeconfig expired",
    });

    await waitFor(() => {
      expect(refreshConnectionAuth).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "WebSocket error",
          description: "Sealos kubeconfig expired",
          variant: "destructive",
        }),
      );
    });
  });

  test("shows destructive toast when server rejects expired kubeconfig (sealosKubeconfigUpdated=false)", async () => {
    const { useTicketWebSocket } = await import("./use-ticket-websocket");
    const refreshConnectionAuth = vi.fn(async () => ({
      token: "new-ws-token",
      sealosKubeconfigUpdated: false,
    }));

    function Probe() {
      useTicketWebSocket({
        ticketId: "ticket-123456",
        token: "initial-ws-token",
        refreshConnectionAuth,
        userId: 42,
        onUserTyping: vi.fn(),
      });
      return null;
    }

    render(<Probe />);
    const ws = FakeWebSocket.instances[0];
    ws!.emitMessage({
      type: "error",
      error: "Sealos kubeconfig expired",
    });

    await waitFor(() => {
      expect(refreshConnectionAuth).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "Sealos kubeconfig expired",
          variant: "destructive",
        }),
      );
    });
  });

  test("stays silent when silent refresh succeeds and confirms kubeconfig update", async () => {
    const { useTicketWebSocket } = await import("./use-ticket-websocket");
    const refreshConnectionAuth = vi.fn(async () => ({
      token: "new-ws-token",
      sealosKubeconfigUpdated: true,
    }));

    function Probe() {
      useTicketWebSocket({
        ticketId: "ticket-123456",
        token: "initial-ws-token",
        refreshConnectionAuth,
        userId: 42,
        onUserTyping: vi.fn(),
      });
      return null;
    }

    render(<Probe />);
    const ws = FakeWebSocket.instances[0];
    ws!.emitMessage({
      type: "error",
      error: "Sealos kubeconfig expired",
    });

    await waitFor(() => expect(refreshConnectionAuth).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(toastMock).not.toHaveBeenCalled();
  });
});

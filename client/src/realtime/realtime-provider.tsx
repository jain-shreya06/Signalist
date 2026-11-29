import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { io } from "socket.io-client";
import { useAuth } from "@/auth/session-context";
import {
  REALTIME_EVENTS,
  type InstrumentIdentity,
  type MarketDataAvailabilityPayload,
  type MarketDataPricePayload,
  type RealtimeEnvelope,
  type RealtimeError,
  type ServerToClientEvents,
  type ClientToServerEvents,
  REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET,
} from "../../../server/src/realtime/realtime-contracts";
import type { Socket } from "socket.io-client";

export type RealtimeConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "authentication_rejected"
  | "unavailable";

export type MarketDataRealtimeEvent = RealtimeEnvelope<MarketDataPricePayload>;
type MarketDataListener = (event: MarketDataRealtimeEvent, connectionEpoch: number) => void;
type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type MarketSubscription = Readonly<{
  instrument: InstrumentIdentity;
  listeners: Set<MarketDataListener>;
}>;

type RealtimeContextValue = Readonly<{
  status: RealtimeConnectionStatus;
  marketDataStatus: MarketDataAvailabilityPayload | null;
  marketDataConnectionEpoch: number;
  subscribeMarketData: (instrument: InstrumentIdentity, listener: MarketDataListener) => () => void;
}>;

const RealtimeContext = createContext<RealtimeContextValue | null>(null);
const MARKET_DATA_SYMBOL = /^[A-Z0-9][A-Z0-9.&-]{0,29}$/;
const EMPTY_REALTIME_CONTEXT = Object.freeze<RealtimeContextValue>({
  status: "disconnected",
  marketDataStatus: null,
  marketDataConnectionEpoch: 0,
  subscribeMarketData: () => () => undefined,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value;
}

function isPriceEvent(value: unknown): value is MarketDataRealtimeEvent {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.eventId !== "string" ||
      !isIsoTimestamp(value.occurredAt) || !isRecord(value.payload)) return false;
  const payload = value.payload;
  const instrument = payload.instrument;
  return isRecord(instrument) &&
    (instrument.exchange === "NSE" || instrument.exchange === "BSE") &&
    typeof instrument.symbol === "string" && MARKET_DATA_SYMBOL.test(instrument.symbol) &&
    payload.currency === "INR" && Number.isSafeInteger(payload.pricePaise) && (payload.pricePaise as number) > 0 &&
    isIsoTimestamp(payload.providerAt) && isIsoTimestamp(payload.receivedAt) &&
    (payload.freshness === "fresh" || payload.freshness === "stale") && isIsoTimestamp(payload.freshUntil) &&
    Date.parse(payload.freshUntil) >= Date.parse(payload.providerAt) &&
    (payload.deliveryKind === "snapshot" || payload.deliveryKind === "update") &&
    typeof payload.providerId === "string" && payload.providerId.length > 0 &&
    (payload.providerInstrumentId === undefined || typeof payload.providerInstrumentId === "string") &&
    (payload.dataMode === "realtime" || payload.dataMode === "delayed");
}

function isEnvelope(value: unknown): value is RealtimeEnvelope<Record<string, unknown>> {
  return isRecord(value) && value.schemaVersion === 1 &&
    typeof value.eventId === "string" && value.eventId.length > 0 &&
    isIsoTimestamp(value.occurredAt) && isRecord(value.payload);
}

function normalizeInstrument(value: InstrumentIdentity): InstrumentIdentity | null {
  if (!value || (value.exchange !== "NSE" && value.exchange !== "BSE") || typeof value.symbol !== "string") return null;
  const symbol = value.symbol.trim().toUpperCase();
  return MARKET_DATA_SYMBOL.test(symbol) ? { exchange: value.exchange, symbol } : null;
}

function instrumentKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

function safeErrorCode(error: unknown): string | undefined {
  if (!isRecord(error) || !isRecord(error.data)) return undefined;
  return typeof error.data.code === "string" ? error.data.code : undefined;
}

function dispatchNotificationRefresh(): void {
  window.dispatchEvent(new Event("signalist:notifications-updated"));
}

function dispatchNotificationCount(unreadCount: number): void {
  window.dispatchEvent(new CustomEvent("signalist:notification-count", { detail: { unreadCount } }));
}

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { state: authState, refreshSession } = useAuth();
  const [status, setStatus] = useState<RealtimeConnectionStatus>("disconnected");
  const [marketDataStatus, setMarketDataStatus] = useState<MarketDataAvailabilityPayload | null>(null);
  const [marketDataConnectionEpoch, setMarketDataConnectionEpoch] = useState(0);
  const socketRef = useRef<TypedSocket | null>(null);
  const subscriptionsRef = useRef(new Map<string, MarketSubscription>());
  const hasConnectedRef = useRef(false);
  const marketDataConnectionEpochRef = useRef(0);
  const marketDataStatusRef = useRef<MarketDataAvailabilityPayload | null>(null);

  const advanceMarketDataConnectionEpoch = useCallback(() => {
    marketDataConnectionEpochRef.current += 1;
    setMarketDataConnectionEpoch(marketDataConnectionEpochRef.current);
  }, []);

  const sendMarketSubscription = useCallback((socket: TypedSocket, subscription: MarketSubscription) => {
    socket.emit(REALTIME_EVENTS.subscribeMarketData, subscription.instrument, (result) => {
      if (!result.ok || result.snapshotState === "unavailable" || result.snapshotState === "unsupported") {
        window.dispatchEvent(new CustomEvent("signalist:market-data-subscription", {
          detail: {
            instrument: subscription.instrument,
            code: result.code ?? "market_data_unavailable",
            snapshotState: result.snapshotState ?? "unavailable",
          },
        }));
      }
    });
  }, []);

  useEffect(() => {
    if (authState.status !== "authenticated") {
      socketRef.current?.disconnect();
      socketRef.current = null;
      subscriptionsRef.current.clear();
      hasConnectedRef.current = false;
      advanceMarketDataConnectionEpoch();
      marketDataStatusRef.current = null;
      setMarketDataStatus(null);
      setStatus("disconnected");
      return;
    }

    setStatus("connecting");
    marketDataStatusRef.current = null;
    setMarketDataStatus(null);
    const socket = io(window.location.origin, {
      path: "/socket.io",
      withCredentials: true,
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: 6,
      reconnectionDelay: 1_000,
      reconnectionDelayMax: 10_000,
      randomizationFactor: 0.5,
      timeout: 10_000,
    }) as unknown as TypedSocket;
    socketRef.current = socket;

    const onConnect = () => {
      hasConnectedRef.current = true;
      advanceMarketDataConnectionEpoch();
      marketDataStatusRef.current = null;
      setMarketDataStatus(null);
      setStatus("connected");
      for (const subscription of subscriptionsRef.current.values()) sendMarketSubscription(socket, subscription);
    };
    const onConnectError = (error: unknown) => {
      if (safeErrorCode(error) === "unauthorized") {
        setStatus("authentication_rejected");
        socket.disconnect();
        void refreshSession();
        return;
      }
      setStatus(hasConnectedRef.current ? "reconnecting" : "unavailable");
    };
    const onDisconnect = () => {
      advanceMarketDataConnectionEpoch();
      marketDataStatusRef.current = null;
      setMarketDataStatus(null);
      setStatus((current) => current === "authentication_rejected"
        ? current
        : socket.active ? "reconnecting" : "disconnected");
    };
    const onReconnectAttempt = () => setStatus("reconnecting");
    const onReconnectFailed = () => setStatus("unavailable");
    const onRealtimeError = (error: RealtimeError) => {
      if (error.code === "unauthorized") {
        setStatus("authentication_rejected");
        socket.disconnect();
        void refreshSession();
      } else if (error.code === "auth_unavailable") {
        setStatus("unavailable");
        void refreshSession().then((session) => {
          if (session.status === "authenticated" && socketRef.current === socket) socket.connect();
        });
      }
    };
    const onSyncRequired = (event: unknown) => {
      if (isEnvelope(event)) window.dispatchEvent(new Event("signalist:realtime-resync"));
    };
    const onWatchlistsChanged = (event: unknown) => {
      if (!isEnvelope(event)) return;
      window.dispatchEvent(new Event("signalist:watchlists-updated"));
      const activeSocket = socketRef.current;
      if (activeSocket?.connected) {
        for (const subscription of subscriptionsRef.current.values()) sendMarketSubscription(activeSocket, subscription);
      }
    };
    const onMarketDataAvailability = (event: unknown) => {
      if (!isEnvelope(event)) return;
      const payload = event.payload;
      const states = ["disabled", "connecting", "connected", "reconnecting", "closed", "error"];
      if (typeof payload.state !== "string" || !states.includes(payload.state) ||
          !Number.isSafeInteger(payload.attempt) || (payload.attempt as number) < 0 ||
          (payload.reason !== undefined && typeof payload.reason !== "string")) return;
      const nextStatus = payload as unknown as MarketDataAvailabilityPayload;
      const wasConnected = marketDataStatusRef.current?.state === "connected";
      const isConnected = nextStatus.state === "connected";
      if (wasConnected !== isConnected) advanceMarketDataConnectionEpoch();
      marketDataStatusRef.current = nextStatus;
      setMarketDataStatus(nextStatus);
    };
    const onNotificationAvailable = (event: unknown) => {
      if (isEnvelope(event)) dispatchNotificationRefresh();
    };
    const onNotificationReadState = (event: unknown) => {
      if (!isEnvelope(event)) return;
      dispatchNotificationRefresh();
      if (typeof event.payload.unreadCount === "number" && Number.isSafeInteger(event.payload.unreadCount)) {
        dispatchNotificationCount(event.payload.unreadCount);
      }
    };
    const onNotificationUnreadCount = (event: unknown) => {
      if (isEnvelope(event) && typeof event.payload.unreadCount === "number" &&
          Number.isSafeInteger(event.payload.unreadCount)) {
        dispatchNotificationCount(event.payload.unreadCount);
      }
    };
    const onPriceAlertLifecycle = (event: unknown) => {
      if (isEnvelope(event)) window.dispatchEvent(new Event("signalist:price-alerts-updated"));
    };
    const onPriceAlertTriggered = (event: unknown) => {
      if (isEnvelope(event)) window.dispatchEvent(new Event("signalist:price-alerts-updated"));
    };
    const onMarketDataUpdate = (event: unknown) => {
      if (!isPriceEvent(event)) return;
      const key = instrumentKey(event.payload.instrument);
      const subscription = subscriptionsRef.current.get(key);
      if (!subscription) return;
      for (const listener of [...subscription.listeners]) {
        try {
          listener(event, marketDataConnectionEpochRef.current);
        } catch {
          // One consumer must not prevent other subscribers from receiving the event.
        }
      }
    };

    socket.on("connect", onConnect);
    socket.on("connect_error", onConnectError);
    socket.on("disconnect", onDisconnect);
    socket.io.on("reconnect_attempt", onReconnectAttempt);
    socket.io.on("reconnect_failed", onReconnectFailed);
    socket.on(REALTIME_EVENTS.error, onRealtimeError);
    socket.on(REALTIME_EVENTS.syncRequired, onSyncRequired);
    socket.on(REALTIME_EVENTS.watchlistChanged, onWatchlistsChanged);
    socket.on(REALTIME_EVENTS.marketDataAvailability, onMarketDataAvailability);
    socket.on(REALTIME_EVENTS.notificationAvailable, onNotificationAvailable);
    socket.on(REALTIME_EVENTS.notificationReadState, onNotificationReadState);
    socket.on(REALTIME_EVENTS.notificationUnreadCount, onNotificationUnreadCount);
    socket.on(REALTIME_EVENTS.priceAlertLifecycle, onPriceAlertLifecycle);
    socket.on(REALTIME_EVENTS.priceAlertTriggered, onPriceAlertTriggered);
    socket.on(REALTIME_EVENTS.marketDataUpdate, onMarketDataUpdate);

    socket.connect();
    return () => {
      socket.off("connect", onConnect);
      socket.off("connect_error", onConnectError);
      socket.off("disconnect", onDisconnect);
      socket.io.off("reconnect_attempt", onReconnectAttempt);
      socket.io.off("reconnect_failed", onReconnectFailed);
      socket.off(REALTIME_EVENTS.error, onRealtimeError);
      socket.off(REALTIME_EVENTS.syncRequired, onSyncRequired);
      socket.off(REALTIME_EVENTS.watchlistChanged, onWatchlistsChanged);
      socket.off(REALTIME_EVENTS.marketDataAvailability, onMarketDataAvailability);
      socket.off(REALTIME_EVENTS.notificationAvailable, onNotificationAvailable);
      socket.off(REALTIME_EVENTS.notificationReadState, onNotificationReadState);
      socket.off(REALTIME_EVENTS.notificationUnreadCount, onNotificationUnreadCount);
      socket.off(REALTIME_EVENTS.priceAlertLifecycle, onPriceAlertLifecycle);
      socket.off(REALTIME_EVENTS.priceAlertTriggered, onPriceAlertTriggered);
      socket.off(REALTIME_EVENTS.marketDataUpdate, onMarketDataUpdate);
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
      hasConnectedRef.current = false;
    };
  }, [authState.status, authState.status === "authenticated" ? authState.user.id : null, advanceMarketDataConnectionEpoch, refreshSession, sendMarketSubscription]);

  const subscribeMarketData = useCallback((value: InstrumentIdentity, listener: MarketDataListener) => {
    const instrument = normalizeInstrument(value);
    if (!instrument) return () => undefined;
    const key = instrumentKey(instrument);
    let subscription = subscriptionsRef.current.get(key);
    const firstListener = !subscription;
    if (firstListener && subscriptionsRef.current.size >= REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET) {
      window.dispatchEvent(new CustomEvent("signalist:market-data-subscription", {
        detail: { instrument, code: "subscription_limit" },
      }));
      return () => undefined;
    }
    if (!subscription) {
      subscription = { instrument, listeners: new Set() };
      subscriptionsRef.current.set(key, subscription);
    }
    subscription.listeners.add(listener);
    const socket = socketRef.current;
    if (firstListener && socket?.connected) sendMarketSubscription(socket, subscription);

    return () => {
      const current = subscriptionsRef.current.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size > 0) return;
      subscriptionsRef.current.delete(key);
      const activeSocket = socketRef.current;
      if (activeSocket?.connected) {
        activeSocket.emit(REALTIME_EVENTS.unsubscribeMarketData, instrument, () => undefined);
      }
    };
  }, [sendMarketSubscription]);

  const contextValue = useMemo(
    () => ({ status, marketDataStatus, marketDataConnectionEpoch, subscribeMarketData }),
    [status, marketDataStatus, marketDataConnectionEpoch, subscribeMarketData],
  );
  return <RealtimeContext.Provider value={contextValue}>{children}</RealtimeContext.Provider>;
}

export function useRealtime() {
  const context = useContext(RealtimeContext);
  if (!context) throw new Error("useRealtime must be used inside RealtimeProvider");
  return context;
}

export function useRealtimeOptional(): RealtimeContextValue {
  return useContext(RealtimeContext) ?? EMPTY_REALTIME_CONTEXT;
}

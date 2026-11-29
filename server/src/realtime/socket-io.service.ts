import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders, Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import {
  validateInstrumentIdentity,
  validateMarketDataPriceEvent,
  validateQuote,
} from "../domain/market-data/market-data.validation.js";
import type { InstrumentIdentity, MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";
import type { NotificationRecord } from "../domain/notifications.js";
import type { NotificationService } from "../services/notification.service.js";
import type {
  InMemoryMarketDataEventPublisher,
  MarketDataStreamStatus,
  MarketDataStreamingService,
} from "../services/market-data-streaming.service.js";
import type { CachedMarketDataQuoteSnapshot } from "../services/market-data.service.js";
import type { WatchlistService } from "../services/watchlist.service.js";
import {
  REALTIME_EVENTS,
  type ClientToServerEvents,
  type InternalRealtimeEvent,
  type MarketDataAvailabilityPayload,
  type MarketDataPricePayload,
  type MarketDataSubscriptionAck,
  type NotificationAvailablePayload,
  type OrderLifecyclePayload,
  type PriceAlertTriggeredPayload,
  type RealtimeEnvelope,
  type RealtimeError,
  type ServerToClientEvents,
  REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET,
} from "./realtime-contracts.js";

const MAX_CONNECTION_ATTEMPTS_PER_MINUTE = 30;
const MAX_CONNECTION_TRACKERS = 2_048;
const MAX_ACTIVE_SOCKET_CONNECTIONS = 2_048;
const MAX_SOCKETS_PER_USER = 10;
const MAX_REQUESTS_PER_WINDOW = 24;
const REQUEST_WINDOW_MS = 10_000;
const MAX_INVALID_EVENTS = 8;
const MAX_UNIQUE_SUBSCRIPTIONS_PER_USER = 50;
const SESSION_REVALIDATION_INTERVAL_MS = 60_000;
const MAX_SOCKET_BUFFER_BYTES = 32 * 1024;
const SOCKET_PATH = "/socket.io";
const ORDER_LIFECYCLE_EVENT_TYPES = new Set([
  "ORDER_PLACED",
  "ORDER_FILLED",
  "ORDER_REJECTED",
  "ORDER_CANCELLED",
  "ORDER_EXPIRED",
]);

type VerifiedSocketSession = Readonly<{
  user: Readonly<{ id: string }>;
  session: Readonly<{ expiresAt: Date | string }>;
}>;

type SocketData = {
  authenticatedUser?: Readonly<{ id: string }>;
  sessionExpiresAt?: number;
  subscriptions: Map<string, InstrumentIdentity>;
  pendingSubscriptions: Map<string, number>;
  requestWindowStart: number;
  requestsInWindow: number;
  invalidEvents: number;
  rejectNextRequest: boolean;
  revalidationTimer?: NodeJS.Timeout;
  cleanedUp: boolean;
};

type InterServerEvents = Record<string, never>;
type RealtimeSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type RealtimeServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type Acknowledge = (result: MarketDataSubscriptionAck) => void;

type RealtimeSocketServiceDependencies = Readonly<{
  getSession: (headers: IncomingHttpHeaders) => Promise<VerifiedSocketSession | null>;
  streamingService: MarketDataStreamingService;
  eventPublisher: Pick<InMemoryMarketDataEventPublisher, "subscribeRealtime">;
  notificationService: NotificationService;
  watchlistService: Pick<WatchlistService, "listInstrumentIdentities">;
  getCachedQuoteSnapshot?: (instrument: InstrumentIdentity) => Promise<CachedMarketDataQuoteSnapshot | undefined>;
}>;

export type RealtimeSocketStats = Readonly<{
  activeConnections: number;
  connections: number;
  disconnections: number;
  authenticationRejections: number;
  invalidEvents: number;
  activeSubscriptions: number;
  deliveryFailures: number;
}>;

export type RealtimeSocketService = Readonly<{
  attach: (server: HttpServer, allowedOrigins: readonly string[]) => void;
  close: () => Promise<void>;
  updateMarketDataStatus: (status: MarketDataStreamStatus) => void;
  getStats: () => RealtimeSocketStats;
  closesHttpServer: () => boolean;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

function instrumentKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

function marketRoom(instrument: InstrumentIdentity): string {
  return `market-data:${instrument.exchange}:${instrument.symbol}`;
}

function userRoom(userId: string): string {
  return `user:${userId}`;
}

function parseExpiry(value: Date | string): number | undefined {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function createEnvelope<T>(eventId: string, occurredAt: Date, payload: T): RealtimeEnvelope<T> {
  return {
    eventId,
    schemaVersion: 1,
    occurredAt: occurredAt.toISOString(),
    payload,
  };
}

function wirePriceEvent(
  event: MarketDataPriceEvent,
  deliveryKind: "snapshot" | "update",
  freshness: "fresh" | "stale",
  freshUntil: Date,
): RealtimeEnvelope<MarketDataPricePayload> {
  const payload: MarketDataPricePayload = {
    instrument: { ...event.instrument },
    currency: event.currency,
    pricePaise: event.pricePaise,
    providerAt: event.providerAt.toISOString(),
    receivedAt: event.receivedAt.toISOString(),
    providerId: event.providerId,
    ...(event.providerInstrumentId === undefined ? {} : { providerInstrumentId: event.providerInstrumentId }),
    dataMode: event.dataMode,
    deliveryKind,
    freshness,
    freshUntil: freshUntil.toISOString(),
  };
  return createEnvelope(event.eventId, event.receivedAt, payload);
}

function wireCachedQuoteSnapshot(snapshot: CachedMarketDataQuoteSnapshot): RealtimeEnvelope<MarketDataPricePayload> {
  const quote = snapshot.quote;
  return createEnvelope(randomUUID(), quote.fetchedAt, {
    instrument: { exchange: quote.exchange, symbol: quote.symbol },
    currency: quote.currency,
    pricePaise: quote.lastTradedPricePaise,
    providerAt: quote.providerAt.toISOString(),
    receivedAt: quote.fetchedAt.toISOString(),
    providerId: quote.providerId,
    dataMode: quote.dataMode,
    deliveryKind: "snapshot",
    freshness: snapshot.freshness,
    freshUntil: snapshot.freshUntil.toISOString(),
  });
}

function safeSocketError(code: RealtimeError["code"]): Error {
  const error = new Error(code === "unauthorized" ? "Authentication required." : "Real-time connection unavailable.");
  Object.assign(error, { data: { code } });
  return error;
}

function notificationPayload(notification: NotificationRecord): NotificationAvailablePayload {
  return {
    notificationId: notification.id,
    sourceEventId: notification.sourceEventId,
    eventType: notification.eventType,
    relatedResourceType: notification.relatedResourceType,
    relatedResourceId: notification.relatedResourceId,
    createdAt: notification.createdAt.toISOString(),
  };
}

function safeAcknowledge(acknowledge: unknown, result: MarketDataSubscriptionAck): void {
  if (typeof acknowledge !== "function") return;
  try {
    (acknowledge as Acknowledge)(result);
  } catch {
    // A disconnected client must not interrupt shared subscription cleanup.
  }
}

export function createRealtimeSocketService(
  dependencies: RealtimeSocketServiceDependencies,
): RealtimeSocketService {
  let io: RealtimeServer | undefined;
  let unsubscribeEvents: (() => void) | undefined;
  let allowedOrigins = new Set<string>();
  let marketDataStatus: MarketDataStreamStatus = {
    state: "disabled",
    reason: "disabled",
    attempt: 0,
  };
  const sockets = new Set<RealtimeSocket>();
  const userConnections = new Map<string, Set<string>>();
  const streamSubscribers = new Map<string, Set<string>>();
  const userSubscribers = new Map<string, Map<string, Set<string>>>();
  const pendingUserSubscriptions = new Map<string, Map<string, number>>();
  const watchlistChangeVersions = new Map<string, number>();
  const watchlistReconciliationPending = new Set<string>();
  const instrumentOperations = new Map<string, Promise<void>>();
  const connectionAttempts = new Map<string, { startedAt: number; count: number }>();
  let authenticationRejections = 0;
  let connectionCount = 0;
  let disconnectionCount = 0;
  let invalidEvents = 0;
  let deliveryFailures = 0;

  function reportDeliveryFailure(): void {
    deliveryFailures += 1;
  }

  async function stopStreamSubscription(instrument: InstrumentIdentity): Promise<void> {
    try {
      if (!await dependencies.streamingService.unsubscribe(instrument)) reportDeliveryFailure();
    } catch {
      reportDeliveryFailure();
    }
  }

  function consumeConnectionAttempt(address: string, now: number): boolean {
    if (connectionAttempts.size >= MAX_CONNECTION_TRACKERS && !connectionAttempts.has(address)) {
      for (const [key, entry] of connectionAttempts) {
        if (now - entry.startedAt >= 60_000) connectionAttempts.delete(key);
      }
      if (connectionAttempts.size >= MAX_CONNECTION_TRACKERS) return false;
    }
    const current = connectionAttempts.get(address);
    if (!current || now - current.startedAt >= 60_000) {
      connectionAttempts.set(address, { startedAt: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= MAX_CONNECTION_ATTEMPTS_PER_MINUTE;
  }

  function publishMarketDataStatus(status: MarketDataStreamStatus): void {
    marketDataStatus = { ...status };
    if (!io) return;
    const payload: MarketDataAvailabilityPayload = {
      state: status.state,
      ...(status.reason === undefined ? {} : { reason: status.reason }),
      attempt: status.attempt,
    };
    try {
      io.volatile.emit(REALTIME_EVENTS.marketDataAvailability, createEnvelope(randomUUID(), new Date(), payload));
    } catch {
      reportDeliveryFailure();
    }
  }

  function publishUnreadCount(userId: string, unreadCount: number): void {
    if (!io || !Number.isSafeInteger(unreadCount) || unreadCount < 0) return;
    const asOf = new Date();
    io.to(userRoom(userId)).volatile.emit(
      REALTIME_EVENTS.notificationUnreadCount,
      createEnvelope(randomUUID(), asOf, { unreadCount, asOf: asOf.toISOString() }),
    );
  }

  function emitInternalEvent(event: InternalRealtimeEvent): void {
    if (!io) return;
    try {
      if (event.type === "market_data_price") {
        const validated = validateMarketDataPriceEvent(event.event);
        if (!validated.success) return;
        const freshness = dependencies.streamingService.getPriceEventFreshness(validated.event);
        const key = instrumentKey(validated.event.instrument);
        const envelope = wirePriceEvent(validated.event, "update", freshness.freshness, freshness.freshUntil);
        for (const socketId of streamSubscribers.get(key) ?? []) {
          const subscriber = io.sockets.sockets.get(socketId);
          const userId = subscriber?.data.authenticatedUser?.id;
          if (subscriber && userId && !watchlistReconciliationPending.has(userId)) {
            subscriber.volatile.emit(REALTIME_EVENTS.marketDataUpdate, envelope);
          }
        }
        return;
      }
      if (event.type === "watchlist_changed") {
        if (userConnections.has(event.userId)) {
          const version = (watchlistChangeVersions.get(event.userId) ?? 0) + 1;
          watchlistChangeVersions.set(event.userId, version);
          watchlistReconciliationPending.add(event.userId);
          void reconcileUserSubscriptions(event.userId, version, event.eventId, event.occurredAt)
            .catch(() => reportDeliveryFailure());
        }
        return;
      }
      if (event.type === "notification_read_state") {
        io.to(userRoom(event.userId)).volatile.emit(
          REALTIME_EVENTS.notificationReadState,
          createEnvelope(event.eventId, event.occurredAt, event.payload),
        );
        if (event.payload.unreadCount !== undefined) publishUnreadCount(event.userId, event.payload.unreadCount);
        return;
      }
      if (event.type === "price_alert_lifecycle") {
        io.to(userRoom(event.userId)).volatile.emit(
          REALTIME_EVENTS.priceAlertLifecycle,
          createEnvelope(event.eventId, event.occurredAt, event.payload),
        );
        return;
      }

      const notification = event.notification;
      const occurredAt = notification.createdAt;
      const envelope = createEnvelope(
        notification.sourceEventId,
        occurredAt,
        notificationPayload(notification),
      );
      const room = userRoom(notification.userId);
      io.to(room).volatile.emit(REALTIME_EVENTS.notificationAvailable, envelope);

      if (
        notification.category === "ORDER_LIFECYCLE" &&
        notification.relatedResourceType === "ORDER" &&
        ORDER_LIFECYCLE_EVENT_TYPES.has(notification.eventType)
      ) {
        const payload: OrderLifecyclePayload = {
          orderId: notification.relatedResourceId,
          eventType: notification.eventType as OrderLifecyclePayload["eventType"],
          occurredAt: occurredAt.toISOString(),
        };
        io.to(room).volatile.emit(
          REALTIME_EVENTS.orderLifecycle,
          createEnvelope(notification.sourceEventId, occurredAt, payload),
        );
      } else if (
        notification.category === "PRICE_ALERT" &&
        notification.relatedResourceType === "PRICE_ALERT" &&
        notification.eventType === "PRICE_ALERT_TRIGGERED"
      ) {
        const payload: PriceAlertTriggeredPayload = {
          alertId: notification.relatedResourceId,
          triggeredAt: occurredAt.toISOString(),
        };
        io.to(room).volatile.emit(
          REALTIME_EVENTS.priceAlertTriggered,
          createEnvelope(notification.sourceEventId, occurredAt, payload),
        );
      }
      void dependencies.notificationService.unreadCount(notification.userId).then((result) => {
        if (result.kind === "counted") publishUnreadCount(notification.userId, result.unreadCount);
      }).catch(() => undefined);
    } catch {
      reportDeliveryFailure();
    }
  }

  async function revalidateSession(socket: RealtimeSocket): Promise<true | "unauthorized" | "auth_unavailable"> {
    const identity = socket.data.authenticatedUser;
    const expiresAt = socket.data.sessionExpiresAt;
    if (!identity || expiresAt === undefined || expiresAt <= Date.now()) return "unauthorized";
    try {
      const session = await dependencies.getSession(socket.request.headers);
      const renewedExpiry = session ? parseExpiry(session.session.expiresAt) : undefined;
      if (!session || session.user.id !== identity.id || renewedExpiry === undefined || renewedExpiry <= Date.now()) {
        return "unauthorized";
      }
      socket.data.sessionExpiresAt = renewedExpiry;
      return true;
    } catch {
      return "auth_unavailable";
    }
  }

  function rejectAuthenticatedSocket(socket: RealtimeSocket, code: RealtimeError["code"]): void {
    try {
      socket.emit(REALTIME_EVENTS.error, { code });
    } catch {
      reportDeliveryFailure();
    }
    socket.disconnect(true);
  }

  function consumeRequest(socket: RealtimeSocket): boolean {
    const now = Date.now();
    if (now - socket.data.requestWindowStart >= REQUEST_WINDOW_MS) {
      socket.data.requestWindowStart = now;
      socket.data.requestsInWindow = 0;
    }
    socket.data.requestsInWindow += 1;
    return socket.data.requestsInWindow <= MAX_REQUESTS_PER_WINDOW;
  }

  function recordInvalidEvent(socket: RealtimeSocket): void {
    socket.data.invalidEvents += 1;
    invalidEvents += 1;
    if (socket.data.invalidEvents >= MAX_INVALID_EVENTS) socket.disconnect(true);
  }

  async function withInstrumentLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = instrumentOperations.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    instrumentOperations.set(key, current);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (instrumentOperations.get(key) === current) instrumentOperations.delete(key);
    }
  }

  function reserveUserSubscription(userId: string, key: string): boolean {
    const active = userSubscribers.get(userId);
    if (active?.has(key)) return true;
    let pending = pendingUserSubscriptions.get(userId);
    if (!pending) {
      pending = new Map();
      pendingUserSubscriptions.set(userId, pending);
    }
    if (!pending.has(key) && (active?.size ?? 0) + pending.size >= MAX_UNIQUE_SUBSCRIPTIONS_PER_USER) return false;
    pending.set(key, (pending.get(key) ?? 0) + 1);
    return true;
  }

  function reserveSocketSubscription(socket: RealtimeSocket, key: string): boolean {
    if (socket.data.subscriptions.has(key)) return true;
    const pending = socket.data.pendingSubscriptions;
    if (!pending.has(key) && socket.data.subscriptions.size + pending.size >= REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET) return false;
    pending.set(key, (pending.get(key) ?? 0) + 1);
    return true;
  }

  function releaseSocketReservation(socket: RealtimeSocket, key: string): void {
    const pending = socket.data.pendingSubscriptions;
    const count = pending.get(key);
    if (count === undefined) return;
    if (count <= 1) pending.delete(key);
    else pending.set(key, count - 1);
  }

  function releaseUserReservation(userId: string, key: string): void {
    const pending = pendingUserSubscriptions.get(userId);
    const count = pending?.get(key);
    if (count === undefined || !pending) return;
    if (count <= 1) pending.delete(key);
    else pending.set(key, count - 1);
    if (pending.size === 0) pendingUserSubscriptions.delete(userId);
  }

  async function acquireSubscription(
    socket: RealtimeSocket,
    instrument: InstrumentIdentity,
  ): Promise<"subscribed" | "subscription_limit" | "unavailable"> {
    const identity = socket.data.authenticatedUser;
    if (!identity) return "unavailable";
    const key = instrumentKey(instrument);
    if (socket.data.subscriptions.has(key)) return "subscribed";
    if (!reserveSocketSubscription(socket, key)) return "subscription_limit";
    if (!reserveUserSubscription(identity.id, key)) {
      releaseSocketReservation(socket, key);
      return "subscription_limit";
    }

    try {
      return await withInstrumentLock(key, async () => {
        if (!socket.connected) return "unavailable";
        if (socket.data.subscriptions.has(key)) return "subscribed";
        let subscribers = streamSubscribers.get(key);
        let newlySubscribed = false;
        if (!subscribers || subscribers.size === 0) {
          const subscribed = await dependencies.streamingService.subscribe(instrument);
          if (!subscribed) return "unavailable";
          newlySubscribed = true;
        }
        if (!socket.connected) {
          if (newlySubscribed) {
            await stopStreamSubscription(instrument);
          }
          return "unavailable";
        }
        try {
          await socket.join(marketRoom(instrument));
        } catch {
          if (newlySubscribed) {
            await stopStreamSubscription(instrument);
          }
          return "unavailable";
        }
        if (!socket.connected) {
          try {
            await socket.leave(marketRoom(instrument));
          } catch {
            reportDeliveryFailure();
          }
          if (newlySubscribed) {
            await stopStreamSubscription(instrument);
          }
          return "unavailable";
        }
        if (!subscribers || subscribers.size === 0) {
          subscribers = new Set();
          streamSubscribers.set(key, subscribers);
        }
        subscribers.add(socket.id);
        let userInstruments = userSubscribers.get(identity.id);
        if (!userInstruments) {
          userInstruments = new Map();
          userSubscribers.set(identity.id, userInstruments);
        }
        let userSockets = userInstruments.get(key);
        if (!userSockets) {
          userSockets = new Set();
          userInstruments.set(key, userSockets);
        }
        userSockets.add(socket.id);
        socket.data.subscriptions.set(key, instrument);
        return "subscribed";
      });
    } finally {
      releaseUserReservation(identity.id, key);
      releaseSocketReservation(socket, key);
    }
  }

  async function releaseSubscription(socket: RealtimeSocket, key: string): Promise<boolean> {
    const instrument = socket.data.subscriptions.get(key);
    if (!instrument) return false;
    const identity = socket.data.authenticatedUser;
    return withInstrumentLock(key, async () => {
      if (!socket.data.subscriptions.has(key)) return false;
      socket.data.subscriptions.delete(key);
      if (socket.connected) {
        try {
          await socket.leave(marketRoom(instrument));
        } catch {
          reportDeliveryFailure();
        }
      }

      const subscribers = streamSubscribers.get(key);
      subscribers?.delete(socket.id);
      const lastSubscriber = subscribers?.size === 0;
      if (lastSubscriber) streamSubscribers.delete(key);

      if (identity) {
        const userInstruments = userSubscribers.get(identity.id);
        const userSockets = userInstruments?.get(key);
        userSockets?.delete(socket.id);
        if (userSockets?.size === 0) userInstruments?.delete(key);
        if (userInstruments?.size === 0) userSubscribers.delete(identity.id);
      }
      if (lastSubscriber) await stopStreamSubscription(instrument);
      return true;
    });
  }

  async function authorizeWatchlistInstrument(
    userId: string,
    instrument: InstrumentIdentity,
  ): Promise<Readonly<{ kind: "allowed"; version: number }> | Readonly<{ kind: "not_in_watchlist" | "unavailable" }>> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (watchlistReconciliationPending.has(userId)) return { kind: "unavailable" };
      const version = watchlistChangeVersions.get(userId) ?? 0;
      let result: Awaited<ReturnType<WatchlistService["listInstrumentIdentities"]>>;
      try {
        result = await dependencies.watchlistService.listInstrumentIdentities(userId);
      } catch {
        return { kind: "unavailable" };
      }
      if ((watchlistChangeVersions.get(userId) ?? 0) !== version) continue;
      if (!result.success) return { kind: "unavailable" };
      return result.value.some((item) => item.exchange === instrument.exchange && item.symbol === instrument.symbol)
        ? { kind: "allowed", version }
        : { kind: "not_in_watchlist" };
    }
    return { kind: "unavailable" };
  }

  async function reconcileUserSubscriptions(
    userId: string,
    version: number,
    eventId: string,
    occurredAt: Date,
  ): Promise<void> {
    let result: Awaited<ReturnType<WatchlistService["listInstrumentIdentities"]>>;
    try {
      result = await dependencies.watchlistService.listInstrumentIdentities(userId);
    } catch {
      result = { success: false, error: "unavailable" };
    }
    if ((watchlistChangeVersions.get(userId) ?? 0) !== version) return;
    const allowed = new Set(result.success ? result.value.map(instrumentKey) : []);
    for (const socket of sockets) {
      if (socket.data.authenticatedUser?.id !== userId) continue;
      for (const key of [...socket.data.subscriptions.keys()]) {
        if (!allowed.has(key)) {
          try {
            await releaseSubscription(socket, key);
          } catch {
            reportDeliveryFailure();
          }
        }
      }
    }
    if ((watchlistChangeVersions.get(userId) ?? 0) !== version) return;
    watchlistReconciliationPending.delete(userId);
    io?.to(userRoom(userId)).volatile.emit(
      REALTIME_EVENTS.watchlistChanged,
      createEnvelope(eventId, occurredAt, { changed: true }),
    );
  }

  async function cleanupSocket(socket: RealtimeSocket): Promise<void> {
    if (socket.data.cleanedUp) return;
    socket.data.cleanedUp = true;
    if (socket.data.revalidationTimer) clearInterval(socket.data.revalidationTimer);
    for (const key of [...socket.data.subscriptions.keys()]) {
      try {
        await releaseSubscription(socket, key);
      } catch {
        reportDeliveryFailure();
      }
    }
    const userId = socket.data.authenticatedUser?.id;
    if (userId) {
      const connections = userConnections.get(userId);
      connections?.delete(socket.id);
      if (connections?.size === 0) {
        userConnections.delete(userId);
        watchlistChangeVersions.delete(userId);
        watchlistReconciliationPending.delete(userId);
      }
    }
    if (sockets.delete(socket)) disconnectionCount += 1;
  }

  async function sendCachedSnapshot(
    socket: RealtimeSocket,
    instrument: InstrumentIdentity,
    userId: string,
    authorizedVersion: number,
  ): Promise<"fresh" | "stale" | "unavailable" | "authorization_changed"> {
    const [priceEventSnapshot, quoteSnapshot] = await Promise.all([
      dependencies.streamingService.getCachedPriceSnapshot(instrument),
      dependencies.getCachedQuoteSnapshot?.(instrument) ?? Promise.resolve(undefined),
    ]);
    if (!socket.connected) return "unavailable";
    if (watchlistReconciliationPending.has(userId) ||
        (watchlistChangeVersions.get(userId) ?? 0) !== authorizedVersion) return "authorization_changed";
    const validatedQuote = quoteSnapshot ? validateQuote(quoteSnapshot.quote) : undefined;
    const validQuoteSnapshot = quoteSnapshot && validatedQuote?.success &&
      validatedQuote.quote.freshness !== "unavailable" &&
      validatedQuote.quote.exchange === instrument.exchange &&
      validatedQuote.quote.symbol === instrument.symbol
      ? quoteSnapshot
      : undefined;
    const quoteIsNewer = validQuoteSnapshot !== undefined &&
      (!priceEventSnapshot ||
        validQuoteSnapshot.quote.providerAt.getTime() > priceEventSnapshot.event.providerAt.getTime() ||
        (validQuoteSnapshot.quote.providerAt.getTime() === priceEventSnapshot.event.providerAt.getTime() &&
          validQuoteSnapshot.quote.fetchedAt.getTime() > priceEventSnapshot.event.receivedAt.getTime()));
    if (quoteIsNewer && validQuoteSnapshot) {
      socket.emit(REALTIME_EVENTS.marketDataUpdate, wireCachedQuoteSnapshot(validQuoteSnapshot));
      return validQuoteSnapshot.freshness;
    }
    if (!priceEventSnapshot) return "unavailable";
    const validated = validateMarketDataPriceEvent(priceEventSnapshot.event);
    if (!validated.success) return "unavailable";
    socket.emit(
      REALTIME_EVENTS.marketDataUpdate,
      wirePriceEvent(validated.event, "snapshot", priceEventSnapshot.freshness, priceEventSnapshot.freshUntil),
    );
    return priceEventSnapshot.freshness;
  }

  async function handleSubscribe(socket: RealtimeSocket, value: unknown, acknowledge: unknown): Promise<void> {
    if (typeof acknowledge !== "function") {
      recordInvalidEvent(socket);
      return;
    }
    if (socket.data.rejectNextRequest) {
      socket.data.rejectNextRequest = false;
      safeAcknowledge(acknowledge, { ok: false, code: "rate_limited" });
      return;
    }
    const sessionState = await revalidateSession(socket);
    if (sessionState !== true) {
      rejectAuthenticatedSocket(socket, sessionState);
      return;
    }
    if (!isRecord(value) || Object.keys(value).some((key) => key !== "exchange" && key !== "symbol") ||
        !Object.hasOwn(value, "exchange") || !Object.hasOwn(value, "symbol")) {
      recordInvalidEvent(socket);
      safeAcknowledge(acknowledge, { ok: false, code: "invalid_payload" });
      return;
    }
    const validated = validateInstrumentIdentity(value);
    if (!validated.success) {
      recordInvalidEvent(socket);
      safeAcknowledge(acknowledge, { ok: false, code: "invalid_instrument" });
      return;
    }
    const userId = socket.data.authenticatedUser?.id;
    if (!userId) {
      rejectAuthenticatedSocket(socket, "unauthorized");
      return;
    }
    const membership = await authorizeWatchlistInstrument(userId, validated.instrument);
    if (membership.kind !== "allowed") {
      safeAcknowledge(acknowledge, {
        ok: false,
        code: membership.kind === "not_in_watchlist" ? "not_in_watchlist" : "watchlist_unavailable",
        instrument: validated.instrument,
        snapshotState: "unavailable",
      });
      return;
    }
    if (watchlistReconciliationPending.has(userId)) {
      safeAcknowledge(acknowledge, {
        ok: false,
        code: "watchlist_unavailable",
        instrument: validated.instrument,
        snapshotState: "unavailable",
      });
      return;
    }
    let subscriptionResult: "subscribed" | "subscription_limit" | "unavailable" = "unavailable";
    try {
      subscriptionResult = await acquireSubscription(socket, validated.instrument);
    } catch {
      subscriptionResult = "unavailable";
    }
    if (subscriptionResult !== "subscribed") {
      let unsupported = false;
      try {
        unsupported = dependencies.streamingService.getStatus().reason === "provider_coverage_unverified";
      } catch {
        unsupported = false;
      }
      let snapshotState: "fresh" | "stale" | "unavailable" | "authorization_changed" = "unavailable";
      try {
        snapshotState = await sendCachedSnapshot(socket, validated.instrument, userId, membership.version);
      } catch {
        snapshotState = "unavailable";
      }
      if (snapshotState === "authorization_changed" || watchlistReconciliationPending.has(userId) ||
          (watchlistChangeVersions.get(userId) ?? 0) !== membership.version) {
        safeAcknowledge(acknowledge, {
          ok: false,
          code: "watchlist_unavailable",
          instrument: validated.instrument,
          snapshotState: "unavailable",
        });
        return;
      }
      safeAcknowledge(acknowledge, {
        ok: false,
        code: subscriptionResult === "subscription_limit" ? "subscription_limit" : unsupported ? "unsupported" : "market_data_unavailable",
        instrument: validated.instrument,
        snapshotAvailable: snapshotState === "fresh" || snapshotState === "stale",
        snapshotState: snapshotState === "fresh" ? "available" : snapshotState === "stale" ? "stale" : unsupported ? "unsupported" : "unavailable",
      });
      return;
    }
    if (watchlistReconciliationPending.has(userId) ||
        (watchlistChangeVersions.get(userId) ?? 0) !== membership.version) {
      await releaseSubscription(socket, instrumentKey(validated.instrument));
      safeAcknowledge(acknowledge, {
        ok: false,
        code: "watchlist_unavailable",
        instrument: validated.instrument,
        snapshotState: "unavailable",
      });
      return;
    }
    let snapshotFreshness: "fresh" | "stale" | "unavailable" | "authorization_changed" = "unavailable";
    try {
      snapshotFreshness = await sendCachedSnapshot(socket, validated.instrument, userId, membership.version);
    } catch {
      snapshotFreshness = "unavailable";
    }
    if (snapshotFreshness === "authorization_changed" || watchlistReconciliationPending.has(userId) ||
        (watchlistChangeVersions.get(userId) ?? 0) !== membership.version) {
      await releaseSubscription(socket, instrumentKey(validated.instrument));
      safeAcknowledge(acknowledge, {
        ok: false,
        code: "watchlist_unavailable",
        instrument: validated.instrument,
        snapshotState: "unavailable",
      });
      return;
    }
    safeAcknowledge(acknowledge, {
      ok: true,
      instrument: validated.instrument,
      snapshotAvailable: snapshotFreshness === "fresh" || snapshotFreshness === "stale",
      snapshotState: snapshotFreshness === "stale" ? "stale" : snapshotFreshness === "fresh" ? "available" : "unavailable",
    });
  }

  async function handleUnsubscribe(socket: RealtimeSocket, value: unknown, acknowledge: unknown): Promise<void> {
    if (typeof acknowledge !== "function") {
      recordInvalidEvent(socket);
      return;
    }
    if (socket.data.rejectNextRequest) {
      socket.data.rejectNextRequest = false;
      safeAcknowledge(acknowledge, { ok: false, code: "rate_limited" });
      return;
    }
    const sessionState = await revalidateSession(socket);
    if (sessionState !== true) {
      rejectAuthenticatedSocket(socket, sessionState);
      return;
    }
    if (!isRecord(value) || Object.keys(value).some((key) => key !== "exchange" && key !== "symbol") ||
        !Object.hasOwn(value, "exchange") || !Object.hasOwn(value, "symbol")) {
      recordInvalidEvent(socket);
      safeAcknowledge(acknowledge, { ok: false, code: "invalid_payload" });
      return;
    }
    const validated = validateInstrumentIdentity(value);
    if (!validated.success) {
      recordInvalidEvent(socket);
      safeAcknowledge(acknowledge, { ok: false, code: "invalid_instrument" });
      return;
    }
    let released = false;
    try {
      released = await releaseSubscription(socket, instrumentKey(validated.instrument));
    } catch {
      released = false;
    }
    safeAcknowledge(acknowledge, released
      ? { ok: true, instrument: validated.instrument }
      : { ok: false, code: "not_subscribed", instrument: validated.instrument });
  }

  async function initializeSocket(socket: RealtimeSocket): Promise<void> {
    const authenticatedUser = socket.data.authenticatedUser;
    if (!authenticatedUser) {
      socket.disconnect(true);
      return;
    }
    socket.data.subscriptions = new Map();
    socket.data.pendingSubscriptions = new Map();
    socket.data.requestWindowStart = Date.now();
    socket.data.requestsInWindow = 0;
    socket.data.invalidEvents = 0;
    socket.data.rejectNextRequest = false;
    socket.data.cleanedUp = false;
    const existingConnections = userConnections.get(authenticatedUser.id);
    if (sockets.size >= MAX_ACTIVE_SOCKET_CONNECTIONS ||
        (existingConnections?.size ?? 0) >= MAX_SOCKETS_PER_USER) {
      socket.emit(REALTIME_EVENTS.error, { code: "rate_limited" });
      socket.disconnect(true);
      return;
    }
    let userSocketIds = existingConnections;
    if (!userSocketIds) {
      userSocketIds = new Set();
      userConnections.set(authenticatedUser.id, userSocketIds);
    }
    userSocketIds.add(socket.id);
    sockets.add(socket);
    connectionCount += 1;

    socket.data.revalidationTimer = setInterval(() => {
      void revalidateSession(socket).then((valid) => {
        if (valid !== true && socket.connected) rejectAuthenticatedSocket(socket, valid);
      });
    }, SESSION_REVALIDATION_INTERVAL_MS);
    socket.data.revalidationTimer.unref();

    socket.onAny((eventName, ...args: unknown[]) => {
      const supported = eventName === REALTIME_EVENTS.subscribeMarketData ||
        eventName === REALTIME_EVENTS.unsubscribeMarketData;
      if (!supported) {
        recordInvalidEvent(socket);
        const acknowledge = args[args.length - 1];
        safeAcknowledge(acknowledge, { ok: false, code: "invalid_payload" });
        return;
      }
      if (!consumeRequest(socket)) socket.data.rejectNextRequest = true;
    });

    socket.on(REALTIME_EVENTS.subscribeMarketData, (instrument, acknowledge) => {
      void handleSubscribe(socket, instrument, acknowledge);
    });
    socket.on(REALTIME_EVENTS.unsubscribeMarketData, (instrument, acknowledge) => {
      void handleUnsubscribe(socket, instrument, acknowledge);
    });
    socket.on("disconnect", () => {
      void cleanupSocket(socket);
    });

    try {
      await socket.join(userRoom(authenticatedUser.id));
    } catch {
      rejectAuthenticatedSocket(socket, "auth_unavailable");
      return;
    }
    if (!socket.connected) {
      await cleanupSocket(socket);
      return;
    }

    socket.emit(REALTIME_EVENTS.ready, createEnvelope(randomUUID(), new Date(), { authenticated: true }));
    socket.emit(REALTIME_EVENTS.syncRequired, createEnvelope(randomUUID(), new Date(), {
      reason: "connection_established",
    }));
    const availability: MarketDataAvailabilityPayload = {
      state: marketDataStatus.state,
      ...(marketDataStatus.reason === undefined ? {} : { reason: marketDataStatus.reason }),
      attempt: marketDataStatus.attempt,
    };
    socket.emit(REALTIME_EVENTS.marketDataAvailability, createEnvelope(randomUUID(), new Date(), availability));

    try {
      const unread = await dependencies.notificationService.unreadCount(authenticatedUser.id);
      if (unread.kind === "counted" && socket.connected) {
        socket.emit(REALTIME_EVENTS.notificationUnreadCount, createEnvelope(randomUUID(), new Date(), {
          unreadCount: unread.unreadCount,
          asOf: new Date().toISOString(),
        }));
      }
    } catch {
      // The authenticated HTTP notification API remains the source of truth.
    }
  }

  return Object.freeze({
    attach(server, origins) {
      if (io) throw new Error("Socket.IO is already attached.");
      const uniqueOrigins = [...new Set(origins)];
      if (uniqueOrigins.length === 0 || uniqueOrigins.some((origin) => !exactOrigin(origin))) {
        throw new Error("Socket.IO requires an explicit HTTP(S) origin allowlist.");
      }
      allowedOrigins = new Set(uniqueOrigins);
      const connectionLimiter = (request: { socket: { remoteAddress?: string } }) => {
        if (sockets.size >= MAX_ACTIVE_SOCKET_CONNECTIONS) return false;
        const address = request.socket.remoteAddress ?? "unknown";
        return consumeConnectionAttempt(address, Date.now());
      };
      const instance: RealtimeServer = new Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>(server, {
        path: SOCKET_PATH,
        cors: { origin: uniqueOrigins, credentials: true, methods: ["GET", "POST"] },
        allowRequest(request, callback) {
          const origin = request.headers.origin;
          if (typeof origin !== "string" || !allowedOrigins.has(origin)) {
            callback("Origin not allowed", false);
            return;
          }
          callback(null, connectionLimiter(request));
        },
        connectTimeout: 10_000,
        maxHttpBufferSize: MAX_SOCKET_BUFFER_BYTES,
        pingInterval: 25_000,
        pingTimeout: 20_000,
        perMessageDeflate: false,
      });
      instance.use(async (socket, next) => {
        try {
          const session = await dependencies.getSession(socket.request.headers);
          const expiresAt = session ? parseExpiry(session.session.expiresAt) : undefined;
          const userId = session?.user.id;
          if (!session || typeof userId !== "string" || !userId.trim() || userId.length > 255 ||
              expiresAt === undefined || expiresAt <= Date.now()) {
            authenticationRejections += 1;
            next(safeSocketError("unauthorized"));
            return;
          }
          socket.data.authenticatedUser = { id: userId };
          socket.data.sessionExpiresAt = expiresAt;
          next();
        } catch {
          authenticationRejections += 1;
          next(safeSocketError("auth_unavailable"));
        }
      });
      instance.on("connection", (socket) => {
        void initializeSocket(socket).catch(() => {
          rejectAuthenticatedSocket(socket, "auth_unavailable");
        });
      });
      io = instance;
      unsubscribeEvents = dependencies.eventPublisher.subscribeRealtime(emitInternalEvent);
    },
    async close() {
      const instance = io;
      unsubscribeEvents?.();
      unsubscribeEvents = undefined;
      if (!instance) return;
      const activeSockets = [...instance.sockets.sockets.values()];
      await Promise.all(activeSockets.map((socket) => cleanupSocket(socket as RealtimeSocket)));
      for (const socket of activeSockets) socket.disconnect(true);
      while (instrumentOperations.size > 0) {
        await Promise.all([...instrumentOperations.values()]);
      }
      io = undefined;
      await instance.close();
    },
    updateMarketDataStatus: publishMarketDataStatus,
    getStats() {
      let activeSubscriptions = 0;
      for (const subscribers of streamSubscribers.values()) activeSubscriptions += subscribers.size;
      return {
        activeConnections: sockets.size,
        connections: connectionCount,
        disconnections: disconnectionCount,
        authenticationRejections,
        invalidEvents,
        activeSubscriptions,
        deliveryFailures,
      };
    },
    closesHttpServer: () => io !== undefined,
  });
}

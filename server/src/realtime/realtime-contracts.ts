import type { InstrumentIdentity, MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";
import type { NotificationEventType, NotificationRecord } from "../domain/notifications.js";
import type { MarketDataStreamStatus } from "../services/market-data-streaming.service.js";

export type { InstrumentIdentity } from "../domain/market-data/market-data.types.js";

export const REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET = 25;

export const REALTIME_EVENTS = Object.freeze({
  ready: "realtime:ready",
  syncRequired: "realtime:sync-required",
  error: "realtime:error",
  subscribeMarketData: "market-data:subscribe",
  unsubscribeMarketData: "market-data:unsubscribe",
  marketDataUpdate: "market-data:update",
  marketDataAvailability: "market-data:availability",
  notificationAvailable: "notifications:available",
  notificationReadState: "notifications:read-state",
  notificationUnreadCount: "notifications:unread-count",
  orderLifecycle: "orders:lifecycle",
  priceAlertLifecycle: "price-alerts:lifecycle",
  priceAlertTriggered: "price-alerts:triggered",
  watchlistChanged: "watchlists:changed",
} as const);

export type RealtimeEnvelope<T> = Readonly<{
  eventId: string;
  schemaVersion: 1;
  occurredAt: string;
  payload: T;
}>;

export type MarketDataPricePayload = Readonly<{
  instrument: InstrumentIdentity;
  currency: "INR";
  pricePaise: number;
  providerAt: string;
  receivedAt: string;
  providerId: string;
  providerInstrumentId?: string;
  dataMode: "realtime" | "delayed";
  deliveryKind: "snapshot" | "update";
  freshness: "fresh" | "stale";
  freshUntil: string;
}>;

export type MarketDataAvailabilityPayload = Readonly<{
  state: MarketDataStreamStatus["state"];
  reason?: MarketDataStreamStatus["reason"];
  attempt: number;
}>;

export type NotificationAvailablePayload = Readonly<{
  notificationId: string;
  sourceEventId: string;
  eventType: NotificationEventType;
  relatedResourceType: NotificationRecord["relatedResourceType"];
  relatedResourceId: string;
  createdAt: string;
}>;

export type NotificationReadStatePayload = Readonly<{
  notificationId: string | null;
  isRead: true;
  readAt: string;
  unreadCount?: number;
}>;

export type OrderLifecyclePayload = Readonly<{
  orderId: string;
  eventType: Extract<NotificationEventType, "ORDER_PLACED" | "ORDER_FILLED" | "ORDER_REJECTED" | "ORDER_CANCELLED" | "ORDER_EXPIRED">;
  occurredAt: string;
}>;

export type PriceAlertTriggeredPayload = Readonly<{
  alertId: string;
  triggeredAt: string;
}>;

export type PriceAlertLifecyclePayload = Readonly<{
  alertId: string;
  eventType: "created" | "updated" | "enabled" | "disabled" | "cancelled";
  status: "ACTIVE" | "DISABLED" | "CANCELLED";
}>;

export type WatchlistChangedPayload = Readonly<{ changed: true }>;

export type RealtimeError = Readonly<{
  code: "unauthorized" | "auth_unavailable" | "invalid_payload" | "rate_limited" | "subscription_unavailable";
}>;

export type MarketDataSubscriptionAck = Readonly<{
  ok: boolean;
  code?: "invalid_payload" | "invalid_instrument" | "rate_limited" | "subscription_limit" | "market_data_unavailable" | "not_subscribed" | "not_in_watchlist" | "watchlist_unavailable" | "unsupported";
  instrument?: InstrumentIdentity;
  snapshotAvailable?: boolean;
  snapshotState?: "available" | "stale" | "unavailable" | "unsupported";
}>;

export type ClientToServerEvents = {
  "market-data:subscribe": (instrument: InstrumentIdentity, acknowledge: (result: MarketDataSubscriptionAck) => void) => void;
  "market-data:unsubscribe": (instrument: InstrumentIdentity, acknowledge: (result: MarketDataSubscriptionAck) => void) => void;
};

export type ServerToClientEvents = {
  "realtime:ready": (event: RealtimeEnvelope<Readonly<{ authenticated: true }>>) => void;
  "realtime:sync-required": (event: RealtimeEnvelope<Readonly<{ reason: "connection_established" }>>) => void;
  "realtime:error": (error: RealtimeError) => void;
  "market-data:update": (event: RealtimeEnvelope<MarketDataPricePayload>) => void;
  "market-data:availability": (event: RealtimeEnvelope<MarketDataAvailabilityPayload>) => void;
  "notifications:available": (event: RealtimeEnvelope<NotificationAvailablePayload>) => void;
  "notifications:read-state": (event: RealtimeEnvelope<NotificationReadStatePayload>) => void;
  "notifications:unread-count": (event: RealtimeEnvelope<Readonly<{ unreadCount: number; asOf: string }>>) => void;
  "orders:lifecycle": (event: RealtimeEnvelope<OrderLifecyclePayload>) => void;
  "price-alerts:lifecycle": (event: RealtimeEnvelope<PriceAlertLifecyclePayload>) => void;
  "price-alerts:triggered": (event: RealtimeEnvelope<PriceAlertTriggeredPayload>) => void;
  "watchlists:changed": (event: RealtimeEnvelope<WatchlistChangedPayload>) => void;
};

export type InternalRealtimeEvent =
  | Readonly<{ type: "market_data_price"; event: MarketDataPriceEvent }>
  | Readonly<{ type: "notification_persisted"; notification: NotificationRecord }>
  | Readonly<{
      type: "notification_read_state";
      userId: string;
      payload: NotificationReadStatePayload;
      eventId: string;
      occurredAt: Date;
    }>
  | Readonly<{
      type: "price_alert_lifecycle";
      userId: string;
      payload: PriceAlertLifecyclePayload;
      eventId: string;
      occurredAt: Date;
    }>
  | Readonly<{
      type: "watchlist_changed";
      userId: string;
      payload: WatchlistChangedPayload;
      eventId: string;
      occurredAt: Date;
    }>;

export type InternalRealtimeEventHandler = (event: InternalRealtimeEvent) => void | PromiseLike<void>;

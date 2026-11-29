import {
  validateInstrumentIdentity,
  validateMarketDataPriceEvent,
} from "../domain/market-data/index.js";
import type {
  InstrumentIdentity,
  MarketDataPriceEvent,
  ProviderCapabilityDescriptor,
} from "../domain/market-data/market-data.types.js";
import type { NotificationRecord } from "../domain/notifications.js";
import type {
  InternalRealtimeEvent,
  InternalRealtimeEventHandler,
  NotificationReadStatePayload,
  PriceAlertLifecyclePayload,
} from "../realtime/realtime-contracts.js";
import type { QuoteCache } from "./market-data-quote-cache.js";
import {
  DEFAULT_QUOTE_CACHE_TTL_MS,
  DEFAULT_QUOTE_MAX_STALENESS_MS,
} from "./market-data.service.js";

export type MarketDataStreamStatus = Readonly<{
  state: "disabled" | "connecting" | "connected" | "reconnecting" | "closed" | "error";
  reason?:
    | "disabled"
    | "missing_token"
    | "provider_coverage_unverified"
    | "invalid_configuration"
    | "websocket_unavailable"
    | "connection_failed"
    | "provider_error"
    | "reconnect_exhausted"
    | "closed";
  attempt: number;
}>;

export type MarketDataStreamProviderHandlers = Readonly<{
  onEvent: (event: unknown) => Promise<void>;
  onStatus: (status: MarketDataStreamStatus) => void;
}>;

export interface MarketDataStreamingProvider {
  readonly providerId: string;
  readonly capabilities?: ProviderCapabilityDescriptor;
  start(handlers: MarketDataStreamProviderHandlers): Promise<void>;
  subscribe(instrument: InstrumentIdentity): Promise<boolean>;
  unsubscribe(instrument: InstrumentIdentity): Promise<boolean>;
  close(): Promise<void>;
}

export interface MarketDataEventPublisher {
  publish(event: MarketDataPriceEvent): void | PromiseLike<void>;
}

export type MarketDataEventHandler = (event: MarketDataPriceEvent) => void | PromiseLike<void>;

function copyEvent(event: MarketDataPriceEvent): MarketDataPriceEvent {
  return {
    ...event,
    instrument: { ...event.instrument },
    providerAt: new Date(event.providerAt.getTime()),
    receivedAt: new Date(event.receivedAt.getTime()),
  };
}

function copyNotification(notification: NotificationRecord): NotificationRecord {
  return {
    ...notification,
    createdAt: new Date(notification.createdAt.getTime()),
    readAt: notification.readAt ? new Date(notification.readAt.getTime()) : null,
  };
}

function copyInternalEvent(event: InternalRealtimeEvent): InternalRealtimeEvent {
  if (event.type === "market_data_price") {
    return { type: event.type, event: copyEvent(event.event) };
  }
  if (event.type === "notification_persisted") {
    return { type: event.type, notification: copyNotification(event.notification) };
  }
  return {
    ...event,
    payload: { ...event.payload },
    occurredAt: new Date(event.occurredAt.getTime()),
  };
}

export class InMemoryMarketDataEventPublisher implements MarketDataEventPublisher {
  private readonly handlers = new Set<MarketDataEventHandler>();
  private readonly realtimeHandlers = new Set<InternalRealtimeEventHandler>();

  constructor(private readonly onConsumerError: (error: unknown) => void = () => undefined) {}

  subscribe(handler: MarketDataEventHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  subscribeRealtime(handler: InternalRealtimeEventHandler): () => void {
    this.realtimeHandlers.add(handler);
    return () => this.realtimeHandlers.delete(handler);
  }

  async publish(event: MarketDataPriceEvent): Promise<void> {
    for (const handler of [...this.handlers]) {
      try {
        await handler(copyEvent(event));
      } catch (error) {
        this.reportConsumerError(error);
        throw error;
      }
    }
    this.dispatchRealtime({ type: "market_data_price", event });
  }

  publishNotification(notification: NotificationRecord): void {
    this.dispatchRealtime({ type: "notification_persisted", notification });
  }

  publishNotificationReadState(
    userId: string,
    payload: NotificationReadStatePayload,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.dispatchRealtime({ type: "notification_read_state", userId, payload, eventId, occurredAt });
  }

  publishPriceAlertLifecycle(
    userId: string,
    payload: PriceAlertLifecyclePayload,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.dispatchRealtime({ type: "price_alert_lifecycle", userId, payload, eventId, occurredAt });
  }

  publishWatchlistChanged(userId: string, eventId: string, occurredAt: Date): void {
    this.dispatchRealtime({
      type: "watchlist_changed",
      userId,
      payload: { changed: true },
      eventId,
      occurredAt,
    });
  }

  private dispatchRealtime(event: InternalRealtimeEvent): void {
    for (const handler of this.realtimeHandlers) {
      try {
        const result = handler(copyInternalEvent(event));
        if (result && typeof result.then === "function") {
          void Promise.resolve(result).catch((error: unknown) => this.reportConsumerError(error));
        }
      } catch (error) {
        this.reportConsumerError(error);
      }
    }
  }

  private reportConsumerError(error: unknown): void {
    try {
      this.onConsumerError(error);
    } catch {
      // Consumer failures must not interrupt provider ingestion.
    }
  }
}

export type MarketDataStreamingServiceOptions = Readonly<{
  clock?: () => Date;
  cacheTtlMs?: number;
  maxStalenessMs?: number;
  maxSubscriptions?: number;
  maxRememberedEvents?: number;
  persistEvent?: (event: MarketDataPriceEvent, scheduledAt: Date) => void | PromiseLike<void>;
  onStatus?: (status: MarketDataStreamStatus) => void;
}>;

export type MarketDataStreamAcceptResult =
  | { accepted: true; cached: boolean }
  | { accepted: false; reason: "invalid_event" | "stale_event" | "future_event" | "duplicate" | "out_of_order" | "event_persistence_failed" };

export type CachedMarketDataPriceSnapshot = Readonly<{
  event: MarketDataPriceEvent;
  freshness: "fresh" | "stale";
  freshUntil: Date;
}>;

export type MarketDataPriceFreshness = Readonly<{
  freshness: "fresh" | "stale";
  freshUntil: Date;
}>;

function instrumentKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

export class MarketDataStreamingService {
  private readonly clock: () => Date;
  private readonly cacheTtlMs: number;
  private readonly maxStalenessMs: number;
  private readonly maxSubscriptions: number;
  private readonly maxRememberedEvents: number;
  private readonly persistEvent: MarketDataStreamingServiceOptions["persistEvent"];
  private readonly onStatus: ((status: MarketDataStreamStatus) => void) | undefined;
  private readonly subscriptions = new Map<string, InstrumentIdentity>();
  private readonly subscriptionReferences = new Map<string, Set<string>>();
  private readonly subscriptionOperations = new Map<string, Promise<boolean>>();
  private readonly eventQueues = new Map<string, Promise<void>>();
  private readonly seenEventIds = new Set<string>();
  private readonly latestProviderAt = new Map<string, number>();
  private status: MarketDataStreamStatus = { state: "disabled", reason: "disabled", attempt: 0 };
  private started = false;

  constructor(
    private readonly provider: MarketDataStreamingProvider,
    private readonly cache: QuoteCache,
    private readonly publisher: MarketDataEventPublisher,
    options: MarketDataStreamingServiceOptions = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_QUOTE_CACHE_TTL_MS;
    this.maxStalenessMs = options.maxStalenessMs ?? DEFAULT_QUOTE_MAX_STALENESS_MS;
    this.maxSubscriptions = options.maxSubscriptions ?? 50;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 5_000;
    this.persistEvent = options.persistEvent;
    this.onStatus = options.onStatus;
    if (
      !Number.isSafeInteger(this.cacheTtlMs) || this.cacheTtlMs < 1 ||
      !Number.isSafeInteger(this.maxStalenessMs) || this.maxStalenessMs < 0 ||
      !Number.isSafeInteger(this.maxSubscriptions) || this.maxSubscriptions < 1 ||
      !Number.isSafeInteger(this.maxRememberedEvents) || this.maxRememberedEvents < 1
    ) throw new TypeError("Market-data streaming configuration is invalid.");
  }

  getStatus(): MarketDataStreamStatus {
    return { ...this.status };
  }

  async getCachedPriceEvent(instrumentValue: unknown): Promise<MarketDataPriceEvent | undefined> {
    return (await this.getCachedPriceSnapshot(instrumentValue))?.event;
  }

  async getCachedPriceSnapshot(instrumentValue: unknown): Promise<CachedMarketDataPriceSnapshot | undefined> {
    const validated = validateInstrumentIdentity(instrumentValue);
    if (!validated.success) return undefined;
    let now: Date;
    try {
      now = this.clock();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return undefined;
      const cached = await this.cache.getPriceEvent(
        this.provider.providerId,
        validated.instrument,
        now,
        this.maxStalenessMs,
      );
      if (!cached) return undefined;
      return {
        event: copyEvent(cached.event),
        freshness: cached.freshUntil > now.getTime() ? "fresh" : "stale",
        freshUntil: new Date(cached.freshUntil),
      };
    } catch {
      return undefined;
    }
  }

  getPriceEventFreshness(event: MarketDataPriceEvent): MarketDataPriceFreshness {
    const freshUntil = new Date(event.providerAt.getTime() + this.cacheTtlMs);
    let nowMs: number;
    try {
      nowMs = this.clock().getTime();
    } catch {
      nowMs = Number.NaN;
    }
    return { freshness: Number.isFinite(nowMs) && nowMs < freshUntil.getTime() ? "fresh" : "stale", freshUntil };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      await this.provider.start({
        onEvent: async (event) => {
          await this.acceptEvent(event);
        },
        onStatus: (status) => this.updateStatus(status),
      });
    } catch {
      this.updateStatus({ state: "error", reason: "connection_failed", attempt: 0 });
    }
  }

  async subscribe(instrumentValue: unknown): Promise<boolean> {
    return this.retainConsumer(instrumentValue, "socket-io");
  }

  async retainConsumer(instrumentValue: unknown, consumerId: unknown): Promise<boolean> {
    const validated = validateInstrumentIdentity(instrumentValue);
    if (!validated.success || typeof consumerId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(consumerId)) return false;
    const instrument = validated.instrument;
    const key = instrumentKey(instrument);
    const references = this.subscriptionReferences.get(key);
    if (references?.has(consumerId)) return true;
    const pending = this.subscriptionOperations.get(key);
    if (pending) {
      try {
        await pending;
      } catch {
        return false;
      }
      return this.retainConsumer(instrument, consumerId);
    }
    if (references && references.size > 0) {
      if (references.size >= 32) return false;
      references.add(consumerId);
      return true;
    }
    if (this.subscriptions.has(key)) {
      this.subscriptionReferences.set(key, new Set([consumerId]));
      return true;
    }
    if (this.subscriptions.size + this.subscriptionOperations.size >= this.maxSubscriptions) return false;

    const operation = Promise.resolve().then(() => this.provider.subscribe(instrument)).then((subscribed) => {
      if (subscribed) {
        this.subscriptions.set(key, instrument);
        this.subscriptionReferences.set(key, new Set([consumerId]));
      }
      return subscribed;
    }).catch(() => false).finally(() => this.subscriptionOperations.delete(key));
    this.subscriptionOperations.set(key, operation);
    return operation;
  }

  async unsubscribe(instrumentValue: unknown): Promise<boolean> {
    return this.releaseConsumer(instrumentValue, "socket-io");
  }

  async releaseConsumer(instrumentValue: unknown, consumerId: unknown): Promise<boolean> {
    const validated = validateInstrumentIdentity(instrumentValue);
    if (!validated.success || typeof consumerId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(consumerId)) return false;
    const instrument = validated.instrument;
    const key = instrumentKey(instrument);
    const pending = this.subscriptionOperations.get(key);
    if (pending) {
      try {
        await pending;
      } catch {
        return false;
      }
      return this.releaseConsumer(instrument, consumerId);
    }
    const references = this.subscriptionReferences.get(key);
    if (!references?.has(consumerId)) return false;
    if (references.size > 1) {
      references.delete(consumerId);
      return true;
    }
    if (!this.subscriptions.has(key)) return false;
    const operation = Promise.resolve().then(() => this.provider.unsubscribe(instrument)).then((unsubscribed) => {
      if (unsubscribed) {
        this.subscriptions.delete(key);
        this.subscriptionReferences.delete(key);
      }
      return unsubscribed;
    }).catch(() => false).finally(() => this.subscriptionOperations.delete(key));
    this.subscriptionOperations.set(key, operation);
    return operation;
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    try {
      await this.provider.close();
    } finally {
      this.subscriptions.clear();
      this.subscriptionReferences.clear();
      this.subscriptionOperations.clear();
      this.updateStatus({ state: "closed", reason: "closed", attempt: 0 });
    }
  }

  private async acceptEvent(value: unknown): Promise<MarketDataStreamAcceptResult> {
    const validated = validateMarketDataPriceEvent(value);
    if (!validated.success || validated.event.providerId !== this.provider.providerId) {
      return { accepted: false, reason: "invalid_event" };
    }
    const identity = instrumentKey(validated.event.instrument);
    const previous = this.eventQueues.get(identity) ?? Promise.resolve();
    const operation = previous.then(() => this.acceptValidatedEvent(validated.event));
    const tail = operation.then(() => undefined, () => undefined);
    this.eventQueues.set(identity, tail);
    try {
      return await operation;
    } finally {
      if (this.eventQueues.get(identity) === tail) this.eventQueues.delete(identity);
    }
  }

  private async acceptValidatedEvent(event: MarketDataPriceEvent): Promise<MarketDataStreamAcceptResult> {
    const identity = instrumentKey(event.instrument);
    if (!this.subscriptions.has(identity)) return { accepted: false, reason: "invalid_event" };
    let now: Date;
    try {
      now = this.clock();
    } catch {
      return { accepted: false, reason: "invalid_event" };
    }
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      return { accepted: false, reason: "invalid_event" };
    }
    const nowMs = now.getTime();
    const providerAtMs = event.providerAt.getTime();
    const receivedAtMs = event.receivedAt.getTime();
    if (receivedAtMs > nowMs || providerAtMs > nowMs) {
      return { accepted: false, reason: "future_event" };
    }
    if (nowMs - providerAtMs > this.maxStalenessMs) {
      return { accepted: false, reason: "stale_event" };
    }

    const eventKey = `${event.providerId}:${identity}:${event.eventId}`;
    if (this.seenEventIds.has(eventKey)) return { accepted: false, reason: "duplicate" };
    const latestAt = this.latestProviderAt.get(identity);
    if (latestAt !== undefined && providerAtMs < latestAt) {
      return { accepted: false, reason: "out_of_order" };
    }

    try {
      await this.persistEvent?.(copyEvent(event), new Date(event.receivedAt.getTime()));
    } catch {
      return { accepted: false, reason: "event_persistence_failed" };
    }

    let cached = false;
    try {
      cached = await this.cache.setPriceEvent(
        event.providerId,
        event.instrument,
        event,
        now,
        this.cacheTtlMs,
        this.maxStalenessMs,
      );
    } catch {
      cached = false;
    }
    if (!cached) {
      let existing: unknown;
      try {
        existing = await this.cache.getPriceEvent(
          event.providerId,
          event.instrument,
          now,
          this.maxStalenessMs,
        );
      } catch {
        existing = undefined;
      }
      if (existing && typeof existing === "object" && "event" in existing) {
        const existingEvent = (existing as { event: MarketDataPriceEvent }).event;
        if (existingEvent.providerAt.getTime() > providerAtMs) {
          return { accepted: false, reason: "out_of_order" };
        }
      }
    }

    try {
      await this.publisher.publish(copyEvent(event));
    } catch {
      return { accepted: false, reason: "event_persistence_failed" };
    }
    this.rememberEvent(eventKey, identity, providerAtMs);
    return { accepted: true, cached };
  }

  private rememberEvent(eventKey: string, identity: string, providerAt: number): void {
    this.seenEventIds.add(eventKey);
    this.latestProviderAt.set(identity, Math.max(this.latestProviderAt.get(identity) ?? 0, providerAt));
    while (this.seenEventIds.size > this.maxRememberedEvents) {
      const oldest = this.seenEventIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seenEventIds.delete(oldest);
    }
    while (this.latestProviderAt.size > this.maxRememberedEvents) {
      const oldest = this.latestProviderAt.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.latestProviderAt.delete(oldest);
    }
  }

  private updateStatus(status: MarketDataStreamStatus): void {
    this.status = { ...status };
    try {
      this.onStatus?.({ ...status });
    } catch {
      // Status observers must not interrupt provider lifecycle handling.
    }
  }
}

export function createMarketDataStreamingService(
  provider: MarketDataStreamingProvider,
  cache: QuoteCache,
  publisher: MarketDataEventPublisher,
  options?: MarketDataStreamingServiceOptions,
): MarketDataStreamingService {
  return new MarketDataStreamingService(provider, cache, publisher, options);
}

import {
  validateInstrumentIdentity,
  validateMarketDataPriceEvent,
} from "../domain/market-data/index.js";
import type {
  InstrumentIdentity,
  MarketDataPriceEvent,
} from "../domain/market-data/market-data.types.js";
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
  start(handlers: MarketDataStreamProviderHandlers): Promise<void>;
  subscribe(instrument: InstrumentIdentity): Promise<boolean>;
  unsubscribe(instrument: InstrumentIdentity): Promise<boolean>;
  close(): Promise<void>;
}

export interface MarketDataEventPublisher {
  publish(event: MarketDataPriceEvent): void;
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

export class InMemoryMarketDataEventPublisher implements MarketDataEventPublisher {
  private readonly handlers = new Set<MarketDataEventHandler>();

  constructor(private readonly onConsumerError: (error: unknown) => void = () => undefined) {}

  subscribe(handler: MarketDataEventHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  publish(event: MarketDataPriceEvent): void {
    for (const handler of this.handlers) {
      try {
        const result = handler(copyEvent(event));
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
  onStatus?: (status: MarketDataStreamStatus) => void;
}>;

export type MarketDataStreamAcceptResult =
  | { accepted: true; cached: boolean }
  | { accepted: false; reason: "invalid_event" | "stale_event" | "future_event" | "duplicate" | "out_of_order" };

function instrumentKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

export class MarketDataStreamingService {
  private readonly clock: () => Date;
  private readonly cacheTtlMs: number;
  private readonly maxStalenessMs: number;
  private readonly maxSubscriptions: number;
  private readonly maxRememberedEvents: number;
  private readonly onStatus: ((status: MarketDataStreamStatus) => void) | undefined;
  private readonly subscriptions = new Map<string, InstrumentIdentity>();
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
    const validated = validateInstrumentIdentity(instrumentValue);
    if (!validated.success) return false;
    const instrument = validated.instrument;
    const key = instrumentKey(instrument);
    if (this.subscriptions.has(key)) return true;
    const pending = this.subscriptionOperations.get(key);
    if (pending) return pending;
    if (this.subscriptions.size + this.subscriptionOperations.size >= this.maxSubscriptions) return false;

    const operation = Promise.resolve().then(() => this.provider.subscribe(instrument)).then((subscribed) => {
      if (subscribed) this.subscriptions.set(key, instrument);
      return subscribed;
    }).catch(() => false).finally(() => this.subscriptionOperations.delete(key));
    this.subscriptionOperations.set(key, operation);
    return operation;
  }

  async unsubscribe(instrumentValue: unknown): Promise<boolean> {
    const validated = validateInstrumentIdentity(instrumentValue);
    if (!validated.success) return false;
    const instrument = validated.instrument;
    const key = instrumentKey(instrument);
    const pending = this.subscriptionOperations.get(key);
    if (pending) {
      try {
        await pending;
      } catch {
        return false;
      }
    }
    if (!this.subscriptions.has(key)) return false;
    const operation = Promise.resolve().then(() => this.provider.unsubscribe(instrument)).then((unsubscribed) => {
      if (unsubscribed) this.subscriptions.delete(key);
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

    this.rememberEvent(eventKey, identity, providerAtMs);
    try {
      this.publisher.publish(copyEvent(event));
    } catch {
      // Publication failures must not interrupt ingestion or trigger reconnect loops.
    }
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

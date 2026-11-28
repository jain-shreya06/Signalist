import {
  validateMarketDataPriceEvent,
  validateQuote,
} from "../domain/market-data/market-data.validation.js";
import type {
  AvailableQuote,
  InstrumentIdentity,
  MarketDataPriceEvent,
} from "../domain/market-data/market-data.types.js";

export type QuoteCacheEntry = Readonly<{
  quote: AvailableQuote;
  freshUntil: number;
}>;

export type PriceEventCacheEntry = Readonly<{
  event: MarketDataPriceEvent;
  freshUntil: number;
}>;

export type QuoteCacheResult<T> = T | PromiseLike<T>;

export interface QuoteCache {
  get(
    providerId: string,
    instrument: InstrumentIdentity,
    now: Date,
    maxStalenessMs: number,
  ): QuoteCacheResult<QuoteCacheEntry | undefined>;
  set(
    providerId: string,
    instrument: InstrumentIdentity,
    quote: unknown,
    now: Date,
    ttlMs: number,
    maxStalenessMs: number,
  ): QuoteCacheResult<boolean>;
  getPriceEvent(
    providerId: string,
    instrument: InstrumentIdentity,
    now: Date,
    maxStalenessMs: number,
  ): QuoteCacheResult<PriceEventCacheEntry | undefined>;
  setPriceEvent(
    providerId: string,
    instrument: InstrumentIdentity,
    event: unknown,
    now: Date,
    ttlMs: number,
    maxStalenessMs: number,
  ): QuoteCacheResult<boolean>;
}

type CacheEntry =
  | (QuoteCacheEntry & Readonly<{ kind: "quote" }>)
  | (PriceEventCacheEntry & Readonly<{ kind: "price_event" }>);

function cacheKey(providerId: string, instrument: InstrumentIdentity): string {
  return JSON.stringify([providerId, instrument.exchange, instrument.symbol]);
}

function copyQuote(quote: AvailableQuote): AvailableQuote {
  return {
    exchange: quote.exchange,
    symbol: quote.symbol,
    currency: quote.currency,
    providerId: quote.providerId,
    providerAt: new Date(quote.providerAt.getTime()),
    fetchedAt: new Date(quote.fetchedAt.getTime()),
    dataMode: quote.dataMode,
    freshness: quote.freshness,
    lastTradedPricePaise: quote.lastTradedPricePaise,
    openPaise: quote.openPaise,
    highPaise: quote.highPaise,
    lowPaise: quote.lowPaise,
    previousClosePaise: quote.previousClosePaise,
    volume: { value: quote.volume.value, unit: quote.volume.unit },
  };
}

function copyPriceEvent(event: MarketDataPriceEvent): MarketDataPriceEvent {
  return {
    ...event,
    instrument: { ...event.instrument },
    providerAt: new Date(event.providerAt.getTime()),
    receivedAt: new Date(event.receivedAt.getTime()),
  };
}

function isValidDuration(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export class InMemoryQuoteCache implements QuoteCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly options: { maxSize?: number } = {}) {
    const maxSize = options.maxSize ?? 500;
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      throw new TypeError("Quote cache capacity must be a positive safe integer.");
    }
    this.maxSize = maxSize;
  }

  private readonly maxSize: number;

  get size(): number {
    return this.entries.size;
  }

  get(
    providerId: string,
    instrument: InstrumentIdentity,
    now: Date,
    maxStalenessMs: number,
  ): QuoteCacheEntry | undefined {
    if (!this.isValidRequest(providerId, instrument, now, maxStalenessMs)) return undefined;
    const key = cacheKey(providerId, instrument);
    const entry = this.entries.get(key);
    if (!entry || entry.kind !== "quote") return undefined;

    const validated = validateQuote(entry.quote);
    const providerAge = now.getTime() - entry.quote.providerAt.getTime();
    if (
      !validated.success ||
      validated.quote.freshness === "unavailable" ||
      validated.quote.exchange !== instrument.exchange ||
      validated.quote.symbol !== instrument.symbol ||
      providerAge > maxStalenessMs
    ) {
      this.entries.delete(key);
      return undefined;
    }

    this.entries.delete(key);
    const refreshedEntry = { ...entry, quote: copyQuote(validated.quote) };
    this.entries.set(key, refreshedEntry);
    return { ...refreshedEntry, quote: copyQuote(refreshedEntry.quote) };
  }

  set(
    providerId: string,
    instrument: InstrumentIdentity,
    quote: unknown,
    now: Date,
    ttlMs: number,
    maxStalenessMs: number,
  ): boolean {
    if (
      !this.isValidRequest(providerId, instrument, now, maxStalenessMs) ||
      !isValidDuration(ttlMs) || ttlMs === 0
    ) return false;

    const validated = validateQuote(quote);
    if (
      !validated.success ||
      validated.quote.freshness === "unavailable" ||
      validated.quote.exchange !== instrument.exchange ||
      validated.quote.symbol !== instrument.symbol
    ) return false;

    const providerAge = now.getTime() - validated.quote.providerAt.getTime();
    if (providerAge < 0 || providerAge > maxStalenessMs) return false;

    for (const [key, entry] of this.entries) {
      const observedAt = entry.kind === "quote"
        ? entry.quote.providerAt.getTime()
        : entry.event.providerAt.getTime();
      if (now.getTime() - observedAt > maxStalenessMs) {
        this.entries.delete(key);
      }
    }

    const key = cacheKey(providerId, instrument);
    this.entries.delete(key);
    this.entries.set(key, {
      kind: "quote",
      quote: copyQuote(validated.quote),
      freshUntil: now.getTime() + ttlMs,
    });
    while (this.entries.size > this.maxSize) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return true;
  }

  getPriceEvent(
    providerId: string,
    instrument: InstrumentIdentity,
    now: Date,
    maxStalenessMs: number,
  ): PriceEventCacheEntry | undefined {
    if (!this.isValidRequest(providerId, instrument, now, maxStalenessMs)) return undefined;
    const key = `${cacheKey(providerId, instrument)}:price-event`;
    const entry = this.entries.get(key);
    if (!entry || entry.kind !== "price_event") return undefined;
    const validated = validateMarketDataPriceEvent(entry.event);
    const ageMs = now.getTime() - entry.event.providerAt.getTime();
    if (
      !validated.success ||
      entry.event.providerId !== providerId ||
      entry.event.instrument.exchange !== instrument.exchange ||
      entry.event.instrument.symbol !== instrument.symbol ||
      ageMs < 0 || ageMs > maxStalenessMs
    ) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    const refreshedEntry = { ...entry, event: copyPriceEvent(validated.event) };
    this.entries.set(key, refreshedEntry);
    return { ...refreshedEntry, event: copyPriceEvent(refreshedEntry.event) };
  }

  setPriceEvent(
    providerId: string,
    instrument: InstrumentIdentity,
    event: unknown,
    now: Date,
    ttlMs: number,
    maxStalenessMs: number,
  ): boolean {
    if (
      !this.isValidRequest(providerId, instrument, now, maxStalenessMs) ||
      !isValidDuration(ttlMs) || ttlMs === 0
    ) return false;
    const validated = validateMarketDataPriceEvent(event);
    if (
      !validated.success ||
      validated.event.providerId !== providerId ||
      validated.event.instrument.exchange !== instrument.exchange ||
      validated.event.instrument.symbol !== instrument.symbol ||
      validated.event.receivedAt.getTime() > now.getTime()
    ) return false;
    const ageMs = now.getTime() - validated.event.providerAt.getTime();
    if (ageMs < 0 || ageMs > maxStalenessMs) return false;

    for (const [key, entry] of this.entries) {
      const observedAt = entry.kind === "quote"
        ? entry.quote.providerAt.getTime()
        : entry.event.providerAt.getTime();
      if (now.getTime() - observedAt > maxStalenessMs) this.entries.delete(key);
    }

    const key = `${cacheKey(providerId, instrument)}:price-event`;
    const previous = this.entries.get(key);
    if (previous?.kind === "price_event" && previous.event.providerAt.getTime() > validated.event.providerAt.getTime()) {
      return false;
    }
    this.entries.delete(key);
    this.entries.set(key, {
      kind: "price_event",
      event: copyPriceEvent(validated.event),
      freshUntil: validated.event.providerAt.getTime() + ttlMs,
    });
    while (this.entries.size > this.maxSize) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return true;
  }

  private isValidRequest(
    providerId: string,
    instrument: InstrumentIdentity,
    now: Date,
    maxStalenessMs: number,
  ): boolean {
    return providerId.trim().length > 0 &&
      Number.isFinite(now.getTime()) &&
      isValidDuration(maxStalenessMs);
  }
}
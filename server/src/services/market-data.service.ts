import {
  isHistoricalInterval,
  isValidHistoricalRange,
  classifyHistoricalFreshness,
  validateHistoricalCandle,
  validateInstrumentIdentity,
  validateQuote,
} from "../domain/market-data/market-data.validation.js";
import type {
  AvailableQuote,
  DataMode,
  HistoricalCandle,
  HistoricalInterval,
  InstrumentIdentity,
  NormalizedQuote,
  ProviderCapabilityDescriptor,
  QuoteStaleReason,
} from "../domain/market-data/market-data.types.js";
import {
  InMemoryQuoteCache,
  type QuoteCache,
  type QuoteCacheEntry,
} from "./market-data-quote-cache.js";

export const DEFAULT_QUOTE_CACHE_TTL_MS = 45_000;
export const DEFAULT_QUOTE_CACHE_MAX_SIZE = 500;
export const DEFAULT_QUOTE_MAX_STALENESS_MS = 300_000;

export type MarketDataServiceErrorCode =
  | "INVALID_INSTRUMENT"
  | "INVALID_CANDLE_INTERVAL"
  | "UNSUPPORTED_INSTRUMENT"
  | "PROVIDER_MAPPING_NOT_FOUND"
  | "ENTITLEMENT_UNVERIFIED"
  | "PROVIDER_CONFIGURATION_INVALID"
  | "PROVIDER_AUTHENTICATION_FAILED"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_RATE_LIMITED"
  | "MALFORMED_PROVIDER_RESPONSE"
  | "QUOTE_UNAVAILABLE"
  | "CANDLE_UNAVAILABLE"
  | "INVALID_CANDLE_RANGE"
  | "CANDLE_RANGE_TOO_LARGE"
  | "UNSUPPORTED_CANDLE_RESOLUTION";

export type MarketDataProviderErrorCode =
  | "unsupported_instrument"
  | "unsupported_exchange"
  | "mapping_not_found"
  | "entitlement_unverified"
  | "missing_quote_configuration"
  | "missing_candle_configuration"
  | "malformed_mapping_configuration"
  | "duplicate_mapping"
  | "mapping_configuration_conflict"
  | "provider_instrument_id_conflict"
  | "provider_unavailable"
  | "provider_rate_limited"
  | "provider_authentication_error"
  | "missing_token"
  | "provider_configuration_invalid"
  | "provider_http_error"
  | "provider_timeout"
  | "malformed_provider_response"
  | "quote_unavailable"
  | "candle_unavailable"
  | "invalid_candle_range"
  | "candle_range_too_large"
  | "unsupported_candle_resolution";

export type MarketDataProviderResult<T> =
  | { success: true; value: T }
  | { success: false; error: MarketDataProviderErrorCode };

export interface MarketDataProvider {
  readonly providerId?: string;
  readonly capabilities?: ProviderCapabilityDescriptor;
  fetchQuote(
    instrument: InstrumentIdentity,
  ): Promise<MarketDataProviderResult<NormalizedQuote>>;
  getVerifiedQuoteModes?(
    instrument: InstrumentIdentity,
  ): MarketDataProviderResult<readonly DataMode[]> | Promise<MarketDataProviderResult<readonly DataMode[]>>;
  fetchQuoteForMode?(
    instrument: InstrumentIdentity,
    dataMode: DataMode,
  ): Promise<MarketDataProviderResult<NormalizedQuote>>;
  fetchCandles(
    instrument: InstrumentIdentity,
    interval: HistoricalInterval,
    range: Readonly<{ from: number; to: number }>,
  ): Promise<MarketDataProviderResult<readonly HistoricalCandle[]>>;
}

export type CachedMarketDataQuoteSnapshot = Readonly<{
  quote: AvailableQuote;
  freshness: "fresh" | "stale";
  freshUntil: Date;
}>;

const SERVICE_MESSAGES: Readonly<Record<MarketDataServiceErrorCode, string>> = {
  INVALID_INSTRUMENT: "A valid NSE or BSE instrument is required.",
  INVALID_CANDLE_INTERVAL: "The requested candle interval is invalid.",
  UNSUPPORTED_INSTRUMENT: "The requested instrument is unsupported.",
  PROVIDER_MAPPING_NOT_FOUND: "No provider mapping exists for the requested instrument.",
  ENTITLEMENT_UNVERIFIED: "Market-data entitlement for this instrument is unverified.",
  PROVIDER_CONFIGURATION_INVALID: "The market-data provider configuration is invalid.",
  PROVIDER_AUTHENTICATION_FAILED: "The market-data provider rejected authentication.",
  PROVIDER_TIMEOUT: "The market-data provider request timed out.",
  PROVIDER_UNAVAILABLE: "The market-data provider is temporarily unavailable.",
  PROVIDER_RATE_LIMITED: "The market-data provider is temporarily rate limited.",
  MALFORMED_PROVIDER_RESPONSE: "The market-data provider returned malformed data.",
  QUOTE_UNAVAILABLE: "A quote is unavailable for the requested instrument.",
  CANDLE_UNAVAILABLE: "Historical candles are unavailable for the requested instrument.",
  INVALID_CANDLE_RANGE: "The requested historical date range is invalid.",
  CANDLE_RANGE_TOO_LARGE: "The requested historical date range exceeds the configured provider limit.",
  UNSUPPORTED_CANDLE_RESOLUTION: "The requested candle resolution is unsupported.",
};

export class MarketDataServiceError extends Error {
  readonly code: MarketDataServiceErrorCode;

  constructor(code: MarketDataServiceErrorCode) {
    super(SERVICE_MESSAGES[code]);
    this.name = "MarketDataServiceError";
    this.code = code;
  }
}

function providerErrorCode(
  error: MarketDataProviderErrorCode,
): MarketDataServiceErrorCode {
  switch (error) {
    case "unsupported_instrument":
    case "unsupported_exchange":
      return "UNSUPPORTED_INSTRUMENT";
    case "mapping_not_found":
      return "PROVIDER_MAPPING_NOT_FOUND";
    case "malformed_mapping_configuration":
    case "duplicate_mapping":
    case "mapping_configuration_conflict":
    case "provider_instrument_id_conflict":
      return "PROVIDER_MAPPING_NOT_FOUND";
    case "entitlement_unverified":
      return "ENTITLEMENT_UNVERIFIED";
    case "missing_quote_configuration":
    case "missing_candle_configuration":
    case "missing_token":
      return "PROVIDER_CONFIGURATION_INVALID";
    case "provider_configuration_invalid":
      return "PROVIDER_CONFIGURATION_INVALID";
    case "provider_rate_limited":
      return "PROVIDER_RATE_LIMITED";
    case "provider_authentication_error":
      return "PROVIDER_AUTHENTICATION_FAILED";
    case "provider_timeout":
      return "PROVIDER_TIMEOUT";
    case "provider_unavailable":
    case "provider_http_error":
      return "PROVIDER_UNAVAILABLE";
    case "malformed_provider_response":
      return "MALFORMED_PROVIDER_RESPONSE";
    case "quote_unavailable":
      return "QUOTE_UNAVAILABLE";
    case "candle_unavailable":
      return "CANDLE_UNAVAILABLE";
    case "invalid_candle_range":
      return "INVALID_CANDLE_RANGE";
    case "candle_range_too_large":
      return "CANDLE_RANGE_TOO_LARGE";
    case "unsupported_candle_resolution":
      return "UNSUPPORTED_CANDLE_RESOLUTION";
    default:
      return "PROVIDER_UNAVAILABLE";
  }
}

export type MarketDataServiceOptions = Readonly<{
  clock?: () => Date;
  cache?: QuoteCache;
  cacheTtlMs?: number;
  maxCacheSize?: number;
  maxStalenessMs?: number;
  preferredDataMode?: DataMode;
}>;

const providerCacheIds = new WeakMap<object, string>();
let nextProviderCacheId = 1;

function providerCacheId(provider: MarketDataProvider): string {
  const configuredId = provider.providerId?.trim();
  if (configuredId) return configuredId;
  const existing = providerCacheIds.get(provider);
  if (existing) return existing;
  const generated = `provider-instance-${nextProviderCacheId}`;
  nextProviderCacheId += 1;
  providerCacheIds.set(provider, generated);
  return generated;
}

function isDataMode(value: unknown): value is DataMode {
  return value === "realtime" || value === "delayed";
}

function cloneQuote(quote: NormalizedQuote): NormalizedQuote {
  if (quote.freshness === "unavailable") {
    return { ...quote, fetchedAt: new Date(quote.fetchedAt.getTime()) };
  }
  return {
    ...quote,
    providerAt: new Date(quote.providerAt.getTime()),
    fetchedAt: new Date(quote.fetchedAt.getTime()),
    volume: { value: quote.volume.value, unit: quote.volume.unit },
  };
}

function staleFallbackReason(code: MarketDataServiceErrorCode): QuoteStaleReason | undefined {
  switch (code) {
    case "PROVIDER_TIMEOUT":
      return "provider_timeout";
    case "PROVIDER_UNAVAILABLE":
      return "provider_unavailable";
    case "PROVIDER_RATE_LIMITED":
      return "provider_rate_limited";
    case "QUOTE_UNAVAILABLE":
      return "quote_unavailable";
    default:
      return undefined;
  }
}

export class MarketDataService {
  private readonly cache: QuoteCache;
  private readonly cacheProviderId: string;
  private readonly clock: () => Date;
  private readonly cacheTtlMs: number;
  private readonly maxStalenessMs: number;
  private readonly preferredDataMode: DataMode;
  private readonly inFlight = new Map<string, Promise<NormalizedQuote>>();

  constructor(
    private readonly provider: MarketDataProvider,
    options: MarketDataServiceOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_QUOTE_CACHE_TTL_MS;
    this.maxStalenessMs = options.maxStalenessMs ?? DEFAULT_QUOTE_MAX_STALENESS_MS;
    const maxCacheSize = options.maxCacheSize ?? DEFAULT_QUOTE_CACHE_MAX_SIZE;
    this.preferredDataMode = options.preferredDataMode ?? "realtime";
    if (
      !Number.isSafeInteger(this.cacheTtlMs) || this.cacheTtlMs <= 0 ||
      !Number.isSafeInteger(this.maxStalenessMs) || this.maxStalenessMs < 0 ||
      !Number.isSafeInteger(maxCacheSize) || maxCacheSize < 1 ||
      !isDataMode(this.preferredDataMode)
    ) {
      throw new TypeError("Market-data service cache configuration is invalid.");
    }
    this.clock = options.clock ?? (() => new Date());
    if (typeof this.clock !== "function") {
      throw new TypeError("Market-data service clock configuration is invalid.");
    }
    this.cache = options.cache ?? new InMemoryQuoteCache({ maxSize: maxCacheSize });
    this.cacheProviderId = providerCacheId(provider);
  }

  getProviderCapabilities(): ProviderCapabilityDescriptor | undefined {
    return this.provider.capabilities;
  }

  async fetchQuote(instrument: unknown): Promise<NormalizedQuote> {
    const identity = validateInstrumentIdentity(instrument);
    if (!identity.success) {
      throw new MarketDataServiceError("INVALID_INSTRUMENT");
    }

    const now = this.readClock();
    let cachedEntry: QuoteCacheEntry | undefined;
    try {
      cachedEntry = await this.readCachedQuote(identity.instrument, now);
    } catch {
      cachedEntry = undefined;
    }
    if (cachedEntry && this.isFresh(cachedEntry, now)) {
      return cloneQuote(cachedEntry.quote);
    }

    const inFlightKey = JSON.stringify([
      this.cacheProviderId,
      identity.instrument.exchange,
      identity.instrument.symbol,
    ]);
    const existing = this.inFlight.get(inFlightKey);
    if (existing) return cloneQuote(await existing);

    const request = Promise.resolve().then(() =>
      this.fetchAndCacheQuote(identity.instrument, cachedEntry),
    );
    this.inFlight.set(inFlightKey, request);
    try {
      return cloneQuote(await request);
    } finally {
      if (this.inFlight.get(inFlightKey) === request) {
        this.inFlight.delete(inFlightKey);
      }
    }
  }

  async getCachedQuoteSnapshot(instrument: unknown): Promise<CachedMarketDataQuoteSnapshot | undefined> {
    const identity = validateInstrumentIdentity(instrument);
    if (!identity.success) return undefined;
    try {
      const now = this.readClock();
      const entry = await this.readCachedQuote(identity.instrument, now);
      if (!entry || !this.isWithinMaxStaleness(entry, now)) return undefined;
      const freshUntil = new Date(entry.quote.providerAt.getTime() + this.cacheTtlMs);
      const freshness = entry.quote.freshness === "fresh" &&
        now.getTime() < freshUntil.getTime() &&
        now.getTime() - entry.quote.providerAt.getTime() <= this.cacheTtlMs
        ? "fresh"
        : "stale";
      return {
        quote: {
          ...cloneQuote(entry.quote),
          freshness,
        } as AvailableQuote,
        freshness,
        freshUntil,
      };
    } catch {
      return undefined;
    }
  }

  private async fetchAndCacheQuote(
    instrument: InstrumentIdentity,
    cachedEntry: QuoteCacheEntry | undefined,
  ): Promise<NormalizedQuote> {
    let quote: NormalizedQuote;
    try {
      quote = await this.fetchFromEligibleProviderModes(instrument);
    } catch (error) {
      const serviceError = error instanceof MarketDataServiceError
        ? error
        : new MarketDataServiceError("PROVIDER_UNAVAILABLE");
      const staleReason = staleFallbackReason(serviceError.code);
      const now = this.readClock();
      if (staleReason && cachedEntry && this.isWithinMaxStaleness(cachedEntry, now)) {
        return this.staleQuote(cachedEntry.quote, staleReason);
      }
      throw serviceError;
    }

    if (quote.freshness === "unavailable") {
      const now = this.readClock();
      if (cachedEntry && this.isWithinMaxStaleness(cachedEntry, now)) {
        return this.staleQuote(cachedEntry.quote, "quote_unavailable");
      }
      return quote;
    }

    const now = this.readClock();
    const providerAge = now.getTime() - quote.providerAt.getTime();
    if (providerAge < 0) {
      throw new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
    }
    if (providerAge > this.maxStalenessMs) {
      throw new MarketDataServiceError("QUOTE_UNAVAILABLE");
    }

    try {
      await this.cache.set(
        this.cacheProviderId,
        instrument,
        quote,
        now,
        this.cacheTtlMs,
        this.maxStalenessMs,
      );
    } catch {
      // Cache failures must not hide a valid provider response.
    }
    return {
      ...quote,
      freshness: quote.freshness === "fresh" && providerAge <= this.cacheTtlMs
        ? "fresh"
        : "stale",
    };
  }

  private async fetchFromEligibleProviderModes(
    instrument: InstrumentIdentity,
  ): Promise<NormalizedQuote> {
    const hasModeResolver = typeof this.provider.getVerifiedQuoteModes === "function";
    const hasModeFetcher = typeof this.provider.fetchQuoteForMode === "function";
    if (hasModeResolver !== hasModeFetcher) {
      throw new MarketDataServiceError("PROVIDER_CONFIGURATION_INVALID");
    }
    if (!hasModeResolver || !hasModeFetcher) {
      const result = await this.fetchProviderQuote(instrument);
      if (!result.success) throw new MarketDataServiceError(providerErrorCode(result.error));
      return this.validateProviderQuote(result.value, instrument);
    }

    let availability: MarketDataProviderResult<readonly DataMode[]>;
    try {
      availability = await this.provider.getVerifiedQuoteModes!(instrument);
    } catch (error) {
      if (error instanceof MarketDataServiceError) throw error;
      throw new MarketDataServiceError("PROVIDER_UNAVAILABLE");
    }
    if (!availability.success) {
      throw new MarketDataServiceError(providerErrorCode(availability.error));
    }
    if (!Array.isArray(availability.value) || availability.value.some((mode) => !isDataMode(mode))) {
      throw new MarketDataServiceError("PROVIDER_CONFIGURATION_INVALID");
    }

    const uniqueModes = [...new Set(availability.value)];
    const fallbackMode: DataMode = this.preferredDataMode === "realtime" ? "delayed" : "realtime";
    const orderedModes = [this.preferredDataMode, fallbackMode]
      .filter((mode) => uniqueModes.includes(mode));
    if (orderedModes.length === 0) {
      throw new MarketDataServiceError("ENTITLEMENT_UNVERIFIED");
    }

    let unavailableQuote: NormalizedQuote | undefined;
    let lastFailure: MarketDataServiceError | undefined;
    for (const mode of orderedModes) {
      let result: MarketDataProviderResult<NormalizedQuote>;
      try {
        result = await this.provider.fetchQuoteForMode!(instrument, mode);
      } catch (error) {
        if (error instanceof MarketDataServiceError) throw error;
        lastFailure = new MarketDataServiceError("PROVIDER_UNAVAILABLE");
        continue;
      }
      if (!result.success) {
        lastFailure = new MarketDataServiceError(providerErrorCode(result.error));
        continue;
      }

      let quote: NormalizedQuote;
      try {
        quote = this.validateProviderQuote(result.value, instrument, mode);
      } catch (error) {
        lastFailure = error instanceof MarketDataServiceError
          ? error
          : new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
        continue;
      }
      if (quote.freshness === "unavailable") {
        unavailableQuote = quote;
        continue;
      }
      return quote;
    }

    if (lastFailure) throw lastFailure;
    if (unavailableQuote) return unavailableQuote;
    throw new MarketDataServiceError("ENTITLEMENT_UNVERIFIED");
  }

  private async fetchProviderQuote(
    instrument: InstrumentIdentity,
  ): Promise<MarketDataProviderResult<NormalizedQuote>> {
    try {
      return await this.provider.fetchQuote(instrument);
    } catch (error) {
      if (error instanceof MarketDataServiceError) throw error;
      throw new MarketDataServiceError("PROVIDER_UNAVAILABLE");
    }
  }

  private validateProviderQuote(
    value: unknown,
    instrument: InstrumentIdentity,
    expectedMode?: DataMode,
  ): NormalizedQuote {
    const validated = validateQuote(value);
    const now = this.readClock();
    if (
      !validated.success ||
      validated.quote.exchange !== instrument.exchange ||
      validated.quote.symbol !== instrument.symbol ||
      validated.quote.fetchedAt.getTime() > now.getTime() ||
      (validated.quote.providerAt !== null && validated.quote.providerAt.getTime() > now.getTime()) ||
      (expectedMode !== undefined && validated.quote.dataMode !== expectedMode) ||
      (this.provider.providerId !== undefined &&
        validated.quote.providerId !== this.provider.providerId.trim())
    ) {
      throw new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
    }
    return validated.quote;
  }

  private async readCachedQuote(
    instrument: InstrumentIdentity,
    now: Date,
  ): Promise<QuoteCacheEntry | undefined> {
    const entry = await this.cache.get(
      this.cacheProviderId,
      instrument,
      now,
      this.maxStalenessMs,
    );
    if (!entry) return undefined;
    const validated = validateQuote(entry.quote);
    if (
      !validated.success ||
      validated.quote.freshness === "unavailable" ||
      validated.quote.exchange !== instrument.exchange ||
      validated.quote.symbol !== instrument.symbol ||
      validated.quote.fetchedAt.getTime() > now.getTime() ||
      validated.quote.providerAt.getTime() > now.getTime() ||
      (this.provider.providerId !== undefined &&
        validated.quote.providerId !== this.provider.providerId.trim())
    ) return undefined;
    return { ...entry, quote: validated.quote };
  }

  private isFresh(entry: QuoteCacheEntry, now: Date): boolean {
    const providerAge = now.getTime() - entry.quote.providerAt.getTime();
    return entry.quote.freshness === "fresh" &&
      now.getTime() < entry.freshUntil &&
      providerAge >= 0 && providerAge <= this.cacheTtlMs;
  }

  private isWithinMaxStaleness(entry: QuoteCacheEntry, now: Date): boolean {
    const providerAge = now.getTime() - entry.quote.providerAt.getTime();
    return providerAge >= 0 && providerAge <= this.maxStalenessMs;
  }

  private staleQuote(quote: AvailableQuote, staleReason: QuoteStaleReason): AvailableQuote {
    return {
      ...(cloneQuote(quote) as AvailableQuote),
      freshness: "stale",
      staleReason,
    };
  }

  private readClock(): Date {
    let now: Date;
    try {
      now = this.clock();
    } catch {
      throw new MarketDataServiceError("PROVIDER_CONFIGURATION_INVALID");
    }
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new MarketDataServiceError("PROVIDER_CONFIGURATION_INVALID");
    }
    return new Date(now.getTime());
  }

  /** Unix-second endpoints are inclusive; candles exactly at either boundary are retained. */
  async fetchCandles(
    instrument: unknown,
    interval: unknown,
    range: Readonly<{ from: number; to: number }>,
  ): Promise<readonly HistoricalCandle[]> {
    const identity = validateInstrumentIdentity(instrument);
    if (!identity.success) {
      throw new MarketDataServiceError("INVALID_INSTRUMENT");
    }
    if (!isHistoricalInterval(interval)) {
      throw new MarketDataServiceError("INVALID_CANDLE_INTERVAL");
    }
    if (!isValidHistoricalRange(range)) {
      throw new MarketDataServiceError("INVALID_CANDLE_RANGE");
    }

    let result: MarketDataProviderResult<readonly HistoricalCandle[]>;
    try {
      result = await this.provider.fetchCandles(
        identity.instrument,
        interval,
        { from: range.from, to: range.to },
      );
    } catch (error) {
      if (error instanceof MarketDataServiceError) throw error;
      throw new MarketDataServiceError("PROVIDER_UNAVAILABLE");
    }

    if (typeof result !== "object" || result === null) {
      throw new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
    }
    if (!result.success) {
      throw new MarketDataServiceError(providerErrorCode(result.error));
    }

    if (!Array.isArray(result.value)) {
      throw new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
    }
    if (result.value.length === 0) {
      throw new MarketDataServiceError("CANDLE_UNAVAILABLE");
    }

    const candles: HistoricalCandle[] = [];
    const seenTimestamps = new Set<number>();
    let seriesProviderId: string | undefined;
    let seriesDataMode: HistoricalCandle["dataMode"] | undefined;
    const configuredProviderId = typeof this.provider.providerId === "string"
      ? this.provider.providerId.trim()
      : "";
    const fromMilliseconds = range.from * 1_000;
    const toMilliseconds = range.to * 1_000;
    const now = this.readClock();
    let seriesProviderInstrumentId: string | undefined;
    for (const providerCandle of result.value) {
      const validated = validateHistoricalCandle(providerCandle);
      if (!validated.success) {
        throw new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
      }
      const candle = validated.candle;
      const timestamp = candle.timestamp.getTime();
      if (
        candle.exchange !== identity.instrument.exchange ||
        candle.symbol !== identity.instrument.symbol ||
        candle.interval !== interval ||
        timestamp < fromMilliseconds ||
        timestamp > toMilliseconds ||
        timestamp > now.getTime() ||
        candle.fetchedAt.getTime() > now.getTime() ||
        seenTimestamps.has(timestamp) ||
        (configuredProviderId.length > 0 && candle.providerId !== configuredProviderId) ||
        (seriesProviderId !== undefined && candle.providerId !== seriesProviderId) ||
        (seriesProviderInstrumentId !== undefined && candle.providerInstrumentId !== undefined &&
          candle.providerInstrumentId !== seriesProviderInstrumentId) ||
        (seriesDataMode !== undefined && candle.dataMode !== seriesDataMode)
      ) throw new MarketDataServiceError("MALFORMED_PROVIDER_RESPONSE");
      seriesProviderId ??= candle.providerId;
      seriesProviderInstrumentId ??= candle.providerInstrumentId;
      seriesDataMode ??= candle.dataMode;
      seenTimestamps.add(timestamp);
      candles.push({
        ...candle,
        timestamp: new Date(timestamp),
        fetchedAt: new Date(candle.fetchedAt.getTime()),
        volume: { ...candle.volume },
        freshness: classifyHistoricalFreshness(candle.timestamp, now, this.maxStalenessMs),
      });
    }
    candles.sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
    return candles;
  }
}

export function createMarketDataService(
  provider: MarketDataProvider,
  options?: MarketDataServiceOptions,
): MarketDataService {
  return new MarketDataService(provider, options);
}

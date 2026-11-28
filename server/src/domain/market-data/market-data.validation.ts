import {
  MARKET_DATA_EXCHANGES,
  type AvailableQuote,
  type DataMode,
  type HistoricalCandle,
  type HistoricalFreshness,
  type HistoricalDataMode,
  type HistoricalInterval,
  type InstrumentIdentity,
  type MarketDataPriceEvent,
  type NormalizedQuote,
  type QuoteStaleReason,
  type UnavailableQuote,
} from "./market-data.types.js";

const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.&-]{0,29}$/;
const DECIMAL_PATTERN = /^\d+(?:\.(\d+))?$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HISTORICAL_INTERVALS = new Set<HistoricalInterval>([
  "1m",
  "5m",
  "15m",
  "30m",
  "1h",
  "1d",
  "1w",
  "1mo",
]);
export const DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS = 300_000;

export function classifyHistoricalFreshness(
  eventAt: Date,
  referenceAt: Date,
  maxAgeMs = DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS,
): HistoricalFreshness {
  const ageMs = referenceAt.getTime() - eventAt.getTime();
  return ageMs >= 0 && ageMs <= maxAgeMs ? "fresh" : "stale";
}

export function isHistoricalInterval(value: unknown): value is HistoricalInterval {
  return typeof value === "string" && HISTORICAL_INTERVALS.has(value as HistoricalInterval);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function normalizeSymbol(value: unknown):
  { success: true; symbol: string } | { success: false; error: "invalid_symbol" } {
  if (typeof value !== "string") return { success: false, error: "invalid_symbol" };
  const symbol = value.trim().toUpperCase();
  return SYMBOL_PATTERN.test(symbol)
    ? { success: true, symbol }
    : { success: false, error: "invalid_symbol" };
}

export function validateExchange(value: unknown):
  | { success: true; exchange: (typeof MARKET_DATA_EXCHANGES)[number] }
  | { success: false; error: "invalid_exchange" } {
  if (typeof value !== "string") return { success: false, error: "invalid_exchange" };
  const exchange = value.trim().toUpperCase();
  return MARKET_DATA_EXCHANGES.some((supported) => supported === exchange)
    ? { success: true, exchange: exchange as (typeof MARKET_DATA_EXCHANGES)[number] }
    : { success: false, error: "invalid_exchange" };
}

export function validateInstrumentIdentity(value: unknown):
  | { success: true; instrument: InstrumentIdentity }
  | { success: false; error: "invalid_instrument_identity" } {
  if (!isRecord(value)) return { success: false, error: "invalid_instrument_identity" };

  const exchangeResult = validateExchange(value.exchange);
  if (!exchangeResult.success) return { success: false, error: "invalid_instrument_identity" };
  const symbolResult = normalizeSymbol(value.symbol);
  if (!symbolResult.success) return { success: false, error: "invalid_instrument_identity" };

  return {
    success: true,
    instrument: { exchange: exchangeResult.exchange, symbol: symbolResult.symbol },
  };
}

export function validatePaiseValue(value: unknown):
  | { success: true; paise: number }
  | { success: false; error: "invalid_paise" } {
  if (!isNonNegativeSafeInteger(value)) return { success: false, error: "invalid_paise" };
  return { success: true, paise: value };
}

/**
 * Strict INR rupee conversion boundary.
 * Only decimal strings are accepted. Provider JSON numbers must be converted
 * to an exact decimal string by the provider adapter before reaching this function.
 */
export function decimalInrToPaise(value: unknown):
  | { success: true; paise: number }
  | { success: false; error: "invalid_decimal" | "nonzero_sub_paise" | "paise_overflow" } {
  if (typeof value !== "string") {
    return { success: false, error: "invalid_decimal" };
  }
  const decimal = value.trim();
  const match = DECIMAL_PATTERN.exec(decimal);
  if (!match) return { success: false, error: "invalid_decimal" };

  const dot = decimal.indexOf(".");
  const rupeesText = dot === -1 ? decimal : decimal.slice(0, dot);
  const rawFraction = match[1] ?? "";
  const fractionText = rawFraction.replace(/0+$/, "");

  if (fractionText.length > 2) {
    return { success: false, error: "nonzero_sub_paise" };
  }

  const paiseFraction = fractionText === ""
    ? 0n
    : fractionText.length === 1
      ? BigInt(fractionText) * 10n
      : BigInt(fractionText);

  const rupees = BigInt(rupeesText);
  const paiseBigInt = rupees * 100n + paiseFraction;
  if (paiseBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { success: false, error: "paise_overflow" };
  }

  const paise = Number(paiseBigInt);
  if (!isNonNegativeSafeInteger(paise)) {
    return { success: false, error: "paise_overflow" };
  }
  return { success: true, paise };
}

export function validateTimestamp(value: unknown):
  | { success: true; timestamp: Date }
  | { success: false; error: "invalid_timestamp" } {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime())
      ? { success: true, timestamp: value }
      : { success: false, error: "invalid_timestamp" };
  }
  if (typeof value !== "string" || !ISO_DATE_PATTERN.test(value)) {
    return { success: false, error: "invalid_timestamp" };
  }
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString().startsWith(value.slice(0, 10))
    ? { success: true, timestamp }
    : { success: false, error: "invalid_timestamp" };
}

/** Unix seconds that can be represented by JavaScript Date in UTC. */
export const MAX_UNIX_TIMESTAMP_SECONDS = 8_640_000_000_000;

export function isRepresentableUnixSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
    && value >= 0 && value <= MAX_UNIX_TIMESTAMP_SECONDS;
}

export function isValidHistoricalRange(
  value: unknown,
): value is Readonly<{ from: number; to: number }> {
  if (!isRecord(value)) return false;
  return isRepresentableUnixSeconds(value.from) &&
    isRepresentableUnixSeconds(value.to) &&
    value.from < value.to;
}

export function validateCanonicalTimestamp(value: unknown):
  | { success: true; timestamp: Date }
  | { success: false; error: "invalid_timestamp" } {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    return { success: false, error: "invalid_timestamp" };
  }
  return { success: true, timestamp: value };
}

export function validateVolume(value: unknown):
  | { success: true; volume: { value: number; unit: "SHARES" } }
  | { success: false; error: "invalid_volume" } {
  if (!isNonNegativeSafeInteger(value)) return { success: false, error: "invalid_volume" };
  return { success: true, volume: { value, unit: "SHARES" } };
}

export function validateCanonicalVolume(value: unknown):
  | { success: true; volume: { value: number; unit: "SHARES" } }
  | { success: false; error: "invalid_volume" | "invalid_volume_unit" } {
  if (!isRecord(value) || value.unit !== "SHARES") {
    return { success: false, error: "invalid_volume_unit" };
  }
  if (!isNonNegativeSafeInteger(value.value)) {
    return { success: false, error: "invalid_volume" };
  }
  return { success: true, volume: { value: value.value, unit: "SHARES" } };
}

function validateProviderId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const providerId = value.trim();
  return providerId.length > 0 ? providerId : undefined;
}

function validateDataMode(value: unknown): value is DataMode {
  return value === "realtime" || value === "delayed";
}

function validateQuoteStaleReason(value: unknown): value is QuoteStaleReason {
  return value === "provider_timeout" || value === "provider_unavailable" ||
    value === "provider_rate_limited" || value === "quote_unavailable";
}

function validateHistoricalDataMode(value: unknown): value is HistoricalDataMode {
  return value === "realtime" || value === "delayed" || value === "end_of_day";
}

export type RawAvailableQuoteInput = Readonly<{
  exchange: unknown;
  symbol: unknown;
  currency: unknown;
  lastTradedPrice: unknown;
  open: unknown;
  high: unknown;
  low: unknown;
  previousClose: unknown;
  volume: unknown;
  volumeUnit: unknown;
  providerId: unknown;
  providerAt: unknown;
  fetchedAt: unknown;
  dataMode: unknown;
  freshness: "fresh" | "stale";
}>;

export type RawUnavailableQuoteInput = Readonly<{
  exchange: unknown;
  symbol: unknown;
  currency: unknown;
  providerId: unknown;
  providerAt: unknown;
  fetchedAt: unknown;
  dataMode: unknown;
  freshness: "unavailable";
  lastTradedPricePaise: unknown;
  openPaise: unknown;
  highPaise: unknown;
  lowPaise: unknown;
  previousClosePaise: unknown;
}>;

export type RawQuoteInput = RawAvailableQuoteInput | RawUnavailableQuoteInput;

function validateAvailablePrices(
  values: readonly unknown[],
): { success: true; prices: number[] } | { success: false; error: string } {
  const prices: number[] = [];
  for (const value of values) {
    const result = decimalInrToPaise(value);
    if (!result.success) return { success: false, error: result.error };
    if (!isPositiveSafeInteger(result.paise)) {
      return { success: false, error: "invalid_quote_price" };
    }
    prices.push(result.paise);
  }
  return { success: true, prices };
}

/** Raw provider-boundary validation: decimal rupees become canonical paise. */
export function validateRawQuote(value: unknown):
  | { success: true; quote: NormalizedQuote }
  | { success: false; error: string } {
  if (!isRecord(value)) return { success: false, error: "invalid_quote" };

  const instrument = validateInstrumentIdentity({
    exchange: value.exchange,
    symbol: value.symbol,
  });
  if (!instrument.success) return { success: false, error: "invalid_instrument_identity" };
  if (value.currency !== "INR") return { success: false, error: "invalid_currency" };
  const providerId = validateProviderId(value.providerId);
  if (!providerId) return { success: false, error: "invalid_provider" };
  if (!validateDataMode(value.dataMode)) return { success: false, error: "invalid_data_mode" };

  const fetched = validateTimestamp(value.fetchedAt);
  if (!fetched.success) return { success: false, error: "invalid_timestamp" };

  if (value.freshness === "unavailable") {
    if (value.providerAt !== null) return { success: false, error: "invalid_timestamp" };
    for (const field of [
      "lastTradedPrice",
      "open",
      "high",
      "low",
      "previousClose",
      "volume",
    ]) {
      if (Object.prototype.hasOwnProperty.call(value, field)) {
        return { success: false, error: "unavailable_quote_has_raw_market_values" };
      }
    }
    if (
      value.lastTradedPricePaise !== null ||
      value.openPaise !== null ||
      value.highPaise !== null ||
      value.lowPaise !== null ||
      value.previousClosePaise !== null
    ) {
      return { success: false, error: "unavailable_quote_has_market_values" };
    }
    return {
      success: true,
      quote: {
        ...instrument.instrument,
        currency: "INR",
        providerId,
        providerAt: null,
        fetchedAt: fetched.timestamp,
        dataMode: value.dataMode,
        freshness: "unavailable",
        lastTradedPricePaise: null,
        openPaise: null,
        highPaise: null,
        lowPaise: null,
        previousClosePaise: null,
        volume: null,
      },
    };
  }

  if (value.freshness !== "fresh" && value.freshness !== "stale") {
    return { success: false, error: "invalid_freshness" };
  }
  const provider = validateTimestamp(value.providerAt);
  if (!provider.success) return { success: false, error: "invalid_timestamp" };
  if (provider.timestamp.getTime() > fetched.timestamp.getTime()) {
    return { success: false, error: "provider_timestamp_after_fetched_at" };
  }

  const prices = validateAvailablePrices([
    value.lastTradedPrice,
    value.open,
    value.high,
    value.low,
    value.previousClose,
  ]);
  if (!prices.success) return { success: false, error: prices.error };
  const [lastPaise, openPaise, highPaise, lowPaise, previousClosePaise] = prices.prices;

  if (
    highPaise < lowPaise ||
    highPaise < openPaise ||
    highPaise < lastPaise ||
    lowPaise > openPaise ||
    lowPaise > lastPaise
  ) {
    return { success: false, error: "invalid_high_low_relationship" };
  }

  if (value.volumeUnit !== "SHARES") return { success: false, error: "invalid_volume_unit" };
  const volume = validateVolume(value.volume);
  if (!volume.success) return { success: false, error: "invalid_volume" };

  const quote: AvailableQuote = {
    ...instrument.instrument,
    currency: "INR",
    providerId,
    providerAt: provider.timestamp,
    fetchedAt: fetched.timestamp,
    dataMode: value.dataMode,
    freshness: value.freshness,
    lastTradedPricePaise: lastPaise,
    openPaise,
    highPaise,
    lowPaise,
    previousClosePaise,
    volume: volume.volume,
  };
  return { success: true, quote };
}

/** Canonical validation: integer-paise values and Date objects only. */
export function validateQuote(value: unknown):
  | { success: true; quote: NormalizedQuote }
  | { success: false; error: string } {
  if (!isRecord(value)) return { success: false, error: "invalid_quote" };

  const instrument = validateInstrumentIdentity({
    exchange: value.exchange,
    symbol: value.symbol,
  });
  if (!instrument.success) return { success: false, error: "invalid_instrument_identity" };
  if (value.currency !== "INR") return { success: false, error: "invalid_currency" };
  const providerId = validateProviderId(value.providerId);
  if (!providerId) return { success: false, error: "invalid_provider" };
  if (!validateDataMode(value.dataMode)) return { success: false, error: "invalid_data_mode" };
  const fetched = validateCanonicalTimestamp(value.fetchedAt);
  if (!fetched.success) return { success: false, error: "invalid_timestamp" };

  if (value.freshness === "unavailable") {
    if (value.staleReason !== undefined) return { success: false, error: "invalid_stale_reason" };
    const providerAt = validateCanonicalTimestamp(value.providerAt);
    if (value.providerAt !== null) {
      return providerAt.success
        ? { success: false, error: "invalid_unavailable_quote_provider_timestamp" }
        : { success: false, error: "invalid_timestamp" };
    }
    if (
      value.lastTradedPricePaise !== null ||
      value.openPaise !== null ||
      value.highPaise !== null ||
      value.lowPaise !== null ||
      value.previousClosePaise !== null ||
      value.volume !== null
    ) {
      return { success: false, error: "unavailable_quote_has_market_values" };
    }
    const quote: UnavailableQuote = {
      ...instrument.instrument,
      currency: "INR",
      providerId,
      providerAt: null,
      fetchedAt: fetched.timestamp,
      dataMode: value.dataMode,
      freshness: "unavailable",
      lastTradedPricePaise: null,
      openPaise: null,
      highPaise: null,
      lowPaise: null,
      previousClosePaise: null,
      volume: null,
    };
    return { success: true, quote };
  }

  if (value.freshness !== "fresh" && value.freshness !== "stale") {
    return { success: false, error: "invalid_freshness" };
  }
  if (
    value.staleReason !== undefined &&
    (value.freshness !== "stale" || !validateQuoteStaleReason(value.staleReason))
  ) {
    return { success: false, error: "invalid_stale_reason" };
  }
  const provider = validateCanonicalTimestamp(value.providerAt);
  if (!provider.success) return { success: false, error: "invalid_timestamp" };
  if (provider.timestamp.getTime() > fetched.timestamp.getTime()) {
    return { success: false, error: "provider_timestamp_after_fetched_at" };
  }

  const paiseFields = [
    value.lastTradedPricePaise,
    value.openPaise,
    value.highPaise,
    value.lowPaise,
    value.previousClosePaise,
  ];
  for (const paise of paiseFields) {
    if (!isPositiveSafeInteger(paise)) return { success: false, error: "invalid_quote_price" };
  }

  const lastPaise = value.lastTradedPricePaise as number;
  const openPaise = value.openPaise as number;
  const highPaise = value.highPaise as number;
  const lowPaise = value.lowPaise as number;
  if (
    highPaise < lowPaise ||
    highPaise < openPaise ||
    highPaise < lastPaise ||
    lowPaise > openPaise ||
    lowPaise > lastPaise
  ) {
    return { success: false, error: "invalid_high_low_relationship" };
  }

  const volume = validateCanonicalVolume(value.volume);
  if (!volume.success) return { success: false, error: "invalid_volume" };
  const quote: AvailableQuote = {
    ...instrument.instrument,
    currency: "INR",
    providerId,
    providerAt: provider.timestamp,
    fetchedAt: fetched.timestamp,
    dataMode: value.dataMode,
    freshness: value.freshness,
    ...(value.staleReason === undefined ? {} : { staleReason: value.staleReason }),
    lastTradedPricePaise: value.lastTradedPricePaise as number,
    openPaise: value.openPaise as number,
    highPaise: value.highPaise as number,
    lowPaise: value.lowPaise as number,
    previousClosePaise: value.previousClosePaise as number,
    volume: volume.volume,
  };
  return { success: true, quote };
}

export type RawHistoricalCandleInput = Readonly<{
  exchange: unknown;
  symbol: unknown;
  currency: unknown;
  timestamp: unknown;
  fetchedAt: unknown;
  interval: unknown;
  open: unknown;
  high: unknown;
  low: unknown;
  close: unknown;
  volume: unknown;
  volumeUnit: unknown;
  providerId: unknown;
  providerInstrumentId?: unknown;
  dataMode: unknown;
  freshness: unknown;
}>;

export type RawHistoricalCandleResult =
  | { success: true; candle: HistoricalCandle }
  | { success: false; error: string };

/** Raw provider-boundary validation: decimal rupees become canonical paise. */
export function validateRawHistoricalCandle(value: unknown): RawHistoricalCandleResult {
  if (!isRecord(value)) return { success: false, error: "invalid_candle" };
  const instrument = validateInstrumentIdentity({
    exchange: value.exchange,
    symbol: value.symbol,
  });
  if (!instrument.success) return { success: false, error: "invalid_instrument_identity" };
  if (value.currency !== "INR") return { success: false, error: "invalid_currency" };
  const timestamp = validateTimestamp(value.timestamp);
  if (!timestamp.success) return { success: false, error: "invalid_timestamp" };
  const fetchedAt = validateTimestamp(value.fetchedAt);
  if (!fetchedAt.success || timestamp.timestamp.getTime() > fetchedAt.timestamp.getTime()) {
    return { success: false, error: "invalid_timestamp" };
  }
  if (typeof value.interval !== "string" || !HISTORICAL_INTERVALS.has(value.interval as HistoricalInterval)) {
    return { success: false, error: "invalid_interval" };
  }
  if (!validateHistoricalDataMode(value.dataMode)) return { success: false, error: "invalid_data_mode" };
  const providerId = validateProviderId(value.providerId);
  if (!providerId) return { success: false, error: "invalid_provider" };
  const providerInstrumentId = value.providerInstrumentId === undefined
    ? undefined
    : validateProviderId(value.providerInstrumentId);
  if (value.providerInstrumentId !== undefined && !providerInstrumentId) {
    return { success: false, error: "invalid_provider_instrument" };
  }
  if (value.freshness !== "fresh" && value.freshness !== "stale") {
    return { success: false, error: "invalid_freshness" };
  }

  const prices = validateAvailablePrices([
    value.open,
    value.high,
    value.low,
    value.close,
  ]);
  if (!prices.success) return { success: false, error: prices.error };
  const [openPaise, highPaise, lowPaise, closePaise] = prices.prices;
  if (
    highPaise < lowPaise ||
    highPaise < openPaise ||
    highPaise < closePaise ||
    lowPaise > openPaise ||
    lowPaise > closePaise
  ) {
    return { success: false, error: "invalid_high_low_relationship" };
  }
  if (value.volumeUnit !== "SHARES") return { success: false, error: "invalid_volume_unit" };
  const volume = validateVolume(value.volume);
  if (!volume.success) return { success: false, error: "invalid_volume" };

  return {
    success: true,
    candle: {
      ...instrument.instrument,
      currency: "INR",
      timestamp: timestamp.timestamp,
      fetchedAt: fetchedAt.timestamp,
      interval: value.interval as HistoricalInterval,
      openPaise,
      highPaise,
      lowPaise,
      closePaise,
      volume: volume.volume,
      providerId,
      ...(providerInstrumentId === undefined ? {} : { providerInstrumentId }),
      dataMode: value.dataMode,
      freshness: value.freshness,
    },
  };
}

/** Canonical candle validation: integer-paise values and Date objects only. */
export function validateHistoricalCandle(value: unknown):
  | { success: true; candle: HistoricalCandle }
  | { success: false; error: string } {
  if (!isRecord(value)) return { success: false, error: "invalid_candle" };
  const instrument = validateInstrumentIdentity({
    exchange: value.exchange,
    symbol: value.symbol,
  });
  if (!instrument.success) return { success: false, error: "invalid_instrument_identity" };
  if (value.currency !== "INR") return { success: false, error: "invalid_currency" };
  const timestamp = validateCanonicalTimestamp(value.timestamp);
  if (!timestamp.success) return { success: false, error: "invalid_timestamp" };
  const fetchedAt = validateCanonicalTimestamp(value.fetchedAt);
  if (!fetchedAt.success || timestamp.timestamp.getTime() > fetchedAt.timestamp.getTime()) {
    return { success: false, error: "invalid_timestamp" };
  }
  if (typeof value.interval !== "string" || !HISTORICAL_INTERVALS.has(value.interval as HistoricalInterval)) {
    return { success: false, error: "invalid_interval" };
  }
  if (!validateHistoricalDataMode(value.dataMode)) return { success: false, error: "invalid_data_mode" };
  const providerId = validateProviderId(value.providerId);
  if (!providerId) return { success: false, error: "invalid_provider" };
  const providerInstrumentId = value.providerInstrumentId === undefined
    ? undefined
    : validateProviderId(value.providerInstrumentId);
  if (value.providerInstrumentId !== undefined && !providerInstrumentId) {
    return { success: false, error: "invalid_provider_instrument" };
  }
  if (value.freshness !== "fresh" && value.freshness !== "stale") {
    return { success: false, error: "invalid_freshness" };
  }

  const paiseFields = [
    value.openPaise,
    value.highPaise,
    value.lowPaise,
    value.closePaise,
  ];
  for (const paise of paiseFields) {
    if (!isPositiveSafeInteger(paise)) return { success: false, error: "invalid_candle_price" };
  }
  const openPaise = value.openPaise as number;
  const highPaise = value.highPaise as number;
  const lowPaise = value.lowPaise as number;
  const closePaise = value.closePaise as number;
  if (
    highPaise < lowPaise ||
    highPaise < openPaise ||
    highPaise < closePaise ||
    lowPaise > openPaise ||
    lowPaise > closePaise
  ) {
    return { success: false, error: "invalid_high_low_relationship" };
  }
  const volume = validateCanonicalVolume(value.volume);
  if (!volume.success) return { success: false, error: "invalid_volume" };

  return {
    success: true,
    candle: {
      ...instrument.instrument,
      currency: "INR",
      timestamp: timestamp.timestamp,
      fetchedAt: fetchedAt.timestamp,
      interval: value.interval as HistoricalInterval,
      openPaise,
      highPaise,
      lowPaise,
      closePaise,
      volume: volume.volume,
      providerId,
      ...(providerInstrumentId === undefined ? {} : { providerInstrumentId }),
      dataMode: value.dataMode,
      freshness: value.freshness as HistoricalFreshness,
    },
  };
}

export function validateMarketDataPriceEvent(value: unknown):
  | { success: true; event: MarketDataPriceEvent }
  | { success: false; error: string } {
  if (!isRecord(value)) return { success: false, error: "invalid_price_event" };
  const instrument = validateInstrumentIdentity(value.instrument);
  if (!instrument.success) return { success: false, error: "invalid_instrument_identity" };
  if (value.currency !== "INR") return { success: false, error: "invalid_currency" };
  if (!isPositiveSafeInteger(value.pricePaise)) return { success: false, error: "invalid_price" };
  const providerAt = validateCanonicalTimestamp(value.providerAt);
  const receivedAt = validateCanonicalTimestamp(value.receivedAt);
  if (!providerAt.success || !receivedAt.success || providerAt.timestamp.getTime() > receivedAt.timestamp.getTime()) {
    return { success: false, error: "invalid_timestamp" };
  }
  const providerId = validateProviderId(value.providerId);
  if (!providerId) return { success: false, error: "invalid_provider" };
  const providerInstrumentId = value.providerInstrumentId === undefined
    ? undefined
    : validateProviderId(value.providerInstrumentId);
  if (value.providerInstrumentId !== undefined && !providerInstrumentId) {
    return { success: false, error: "invalid_provider_instrument" };
  }
  if (!validateDataMode(value.dataMode)) return { success: false, error: "invalid_data_mode" };
  if (typeof value.eventId !== "string" || value.eventId.trim().length === 0 || value.eventId.length > 256) {
    return { success: false, error: "invalid_event_id" };
  }
  return {
    success: true,
    event: {
      instrument: instrument.instrument,
      currency: "INR",
      pricePaise: value.pricePaise,
      providerAt: new Date(providerAt.timestamp.getTime()),
      receivedAt: new Date(receivedAt.timestamp.getTime()),
      providerId,
      ...(providerInstrumentId === undefined ? {} : { providerInstrumentId }),
      dataMode: value.dataMode,
      eventId: value.eventId.trim(),
    },
  };
}
export const MARKET_DATA_EXCHANGES = ["NSE", "BSE"] as const;
export type MarketDataExchange = (typeof MARKET_DATA_EXCHANGES)[number];

export const MARKET_DATA_INTERVALS = ["1m", "5m", "15m", "30m", "1h", "1d", "1w", "1mo"] as const;
export type HistoricalInterval = (typeof MARKET_DATA_INTERVALS)[number];

export type InstrumentIdentity = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
}>;

type MarketDataQuoteMetadata = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
  currency: "INR";
  providerId: string;
  providerAt: string | null;
  fetchedAt: string;
  dataMode: "realtime" | "delayed";
}>;

export type AvailableMarketDataQuote = MarketDataQuoteMetadata & Readonly<{
  providerAt: string;
  freshness: "fresh" | "stale";
  staleReason?: "provider_timeout" | "provider_unavailable" | "provider_rate_limited" | "quote_unavailable";
  lastTradedPricePaise: number;
  openPaise: number;
  highPaise: number;
  lowPaise: number;
  previousClosePaise: number;
  volume: Readonly<{ value: number; unit: "SHARES" }>;
}>;

export type UnavailableMarketDataQuote = MarketDataQuoteMetadata & Readonly<{
  providerAt: null;
  freshness: "unavailable";
  lastTradedPricePaise: null;
  openPaise: null;
  highPaise: null;
  lowPaise: null;
  previousClosePaise: null;
  volume: null;
}>;

export type MarketDataQuote = AvailableMarketDataQuote | UnavailableMarketDataQuote;

export type HistoricalCandle = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
  currency: "INR";
  timestamp: string;
  fetchedAt: string;
  interval: HistoricalInterval;
  openPaise: number;
  highPaise: number;
  lowPaise: number;
  closePaise: number;
  volume: Readonly<{ value: number; unit: "SHARES" }>;
  providerId: string;
  providerInstrumentId?: string;
  dataMode: "realtime" | "delayed" | "end_of_day";
  freshness: "fresh" | "stale";
}>;

export type HistoricalCandleRequest = InstrumentIdentity & Readonly<{
  interval: HistoricalInterval;
  from: number;
  to: number;
}>;

export type MarketDataApiErrorCode =
  | "unauthorized"
  | "invalid_instrument"
  | "invalid_candle_interval"
  | "unsupported_instrument"
  | "provider_mapping_not_found"
  | "market_data_entitlement_unverified"
  | "market_data_provider_configuration_invalid"
  | "market_data_provider_authentication_failed"
  | "market_data_provider_timeout"
  | "market_data_unavailable"
  | "provider_rate_limited"
  | "provider_response_malformed"
  | "quote_unavailable"
  | "candle_unavailable"
  | "invalid_candle_range"
  | "candle_range_too_large"
  | "unsupported_candle_resolution"
  | "network_error"
  | "invalid_response"
  | "http_error";

const API_ERROR_CODES = new Set<MarketDataApiErrorCode>([
  "unauthorized",
  "invalid_instrument",
  "invalid_candle_interval",
  "unsupported_instrument",
  "provider_mapping_not_found",
  "market_data_entitlement_unverified",
  "market_data_provider_configuration_invalid",
  "market_data_provider_authentication_failed",
  "market_data_provider_timeout",
  "market_data_unavailable",
  "provider_rate_limited",
  "provider_response_malformed",
  "quote_unavailable",
  "candle_unavailable",
  "invalid_candle_range",
  "candle_range_too_large",
  "unsupported_candle_resolution",
]);

const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.&-]{0,29}$/;
const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_UNIX_TIMESTAMP_SECONDS = 8_640_000_000_000;

export class MarketDataApiError extends Error {
  constructor(
    readonly code: MarketDataApiErrorCode,
    readonly status: number | null,
  ) {
    super(code);
    this.name = "MarketDataApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isExchange(value: unknown): value is MarketDataExchange {
  return typeof value === "string" && MARKET_DATA_EXCHANGES.includes(value as MarketDataExchange);
}

function isInterval(value: unknown): value is HistoricalInterval {
  return typeof value === "string" && MARKET_DATA_INTERVALS.includes(value as HistoricalInterval);
}

function isPaise(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositivePaise(value: unknown): value is number {
  return isPaise(value) && value > 0;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isProviderId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 100;
}

function parseVolume(value: unknown): HistoricalCandle["volume"] | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["value", "unit"])) return null;
  if (!Number.isSafeInteger(value.value) || (value.value as number) < 0 || value.unit !== "SHARES") return null;
  return { value: value.value as number, unit: "SHARES" };
}

export function normalizeInstrumentIdentity(value: unknown): InstrumentIdentity | null {
  if (!isRecord(value) || typeof value.exchange !== "string" || typeof value.symbol !== "string") return null;
  const exchange = value.exchange.trim().toUpperCase();
  const symbol = value.symbol.trim().toUpperCase();
  if (!isExchange(exchange) || !SYMBOL_PATTERN.test(symbol)) return null;
  return { exchange, symbol };
}

function isExpectedInstrument(value: Record<string, unknown>, expected: InstrumentIdentity): boolean {
  return value.exchange === expected.exchange && value.symbol === expected.symbol;
}

const QUOTE_KEYS = [
  "exchange", "symbol", "currency", "providerId", "providerAt", "fetchedAt", "dataMode", "freshness",
  "staleReason", "lastTradedPricePaise", "openPaise", "highPaise", "lowPaise", "previousClosePaise", "volume",
] as const;

export function parseMarketDataQuote(value: unknown, expected: InstrumentIdentity): MarketDataQuote | null {
  if (!isRecord(value) || !hasOnlyKeys(value, QUOTE_KEYS)) return null;
  if (
    !isExpectedInstrument(value, expected) || value.currency !== "INR" || !isProviderId(value.providerId) ||
    !(value.providerAt === null || isTimestamp(value.providerAt)) || !isTimestamp(value.fetchedAt) ||
    (value.dataMode !== "realtime" && value.dataMode !== "delayed") ||
    (value.freshness !== "fresh" && value.freshness !== "stale" && value.freshness !== "unavailable")
  ) return null;

  const staleReason = value.staleReason;
  if (staleReason !== undefined && staleReason !== "provider_timeout" && staleReason !== "provider_unavailable" &&
      staleReason !== "provider_rate_limited" && staleReason !== "quote_unavailable") return null;
  if (value.freshness !== "stale" && staleReason !== undefined) return null;

  if (value.freshness === "unavailable") {
    if (
      value.providerAt !== null || value.lastTradedPricePaise !== null || value.openPaise !== null ||
      value.highPaise !== null || value.lowPaise !== null || value.previousClosePaise !== null || value.volume !== null
    ) return null;
    return {
      exchange: expected.exchange,
      symbol: expected.symbol,
      currency: "INR",
      providerId: value.providerId,
      providerAt: null,
      fetchedAt: value.fetchedAt,
      dataMode: value.dataMode,
      freshness: "unavailable",
      lastTradedPricePaise: null,
      openPaise: null,
      highPaise: null,
      lowPaise: null,
      previousClosePaise: null,
      volume: null,
    };
  }

  if (
    !isTimestamp(value.providerAt) || new Date(value.providerAt).getTime() > new Date(value.fetchedAt).getTime() ||
    !isPositivePaise(value.lastTradedPricePaise) || !isPositivePaise(value.openPaise) ||
    !isPositivePaise(value.highPaise) || !isPositivePaise(value.lowPaise) || !isPositivePaise(value.previousClosePaise)
  ) return null;
  if (
    (value.highPaise as number) < Math.max(value.openPaise as number, value.lastTradedPricePaise as number) ||
    (value.lowPaise as number) > Math.min(value.openPaise as number, value.lastTradedPricePaise as number)
  ) return null;
  const volume = parseVolume(value.volume);
  if (!volume) return null;

  return {
    exchange: expected.exchange,
    symbol: expected.symbol,
    currency: "INR",
    providerId: value.providerId,
    providerAt: value.providerAt,
    fetchedAt: value.fetchedAt,
    dataMode: value.dataMode,
    freshness: value.freshness,
    ...(staleReason ? { staleReason } : {}),
    lastTradedPricePaise: value.lastTradedPricePaise,
    openPaise: value.openPaise,
    highPaise: value.highPaise,
    lowPaise: value.lowPaise,
    previousClosePaise: value.previousClosePaise,
    volume,
  };
}

const CANDLE_KEYS = [
  "exchange", "symbol", "currency", "timestamp", "fetchedAt", "interval", "openPaise", "highPaise", "lowPaise", "closePaise",
  "volume", "providerId", "providerInstrumentId", "dataMode", "freshness",
] as const;

function parseCandle(value: unknown, expected: HistoricalCandleRequest): HistoricalCandle | null {
  if (!isRecord(value) || !hasOnlyKeys(value, CANDLE_KEYS) || !isExpectedInstrument(value, expected)) return null;
  if (
    value.currency !== "INR" || !isTimestamp(value.timestamp) || !isTimestamp(value.fetchedAt) ||
    new Date(value.timestamp).getTime() > new Date(value.fetchedAt).getTime() ||
    value.interval !== expected.interval ||
    !isPositivePaise(value.openPaise) || !isPositivePaise(value.highPaise) ||
    !isPositivePaise(value.lowPaise) || !isPositivePaise(value.closePaise) ||
    !isProviderId(value.providerId) ||
    (value.providerInstrumentId !== undefined && !isProviderId(value.providerInstrumentId)) ||
    (value.freshness !== "fresh" && value.freshness !== "stale") ||
    (value.dataMode !== "realtime" && value.dataMode !== "delayed" && value.dataMode !== "end_of_day")
  ) return null;
  const volume = parseVolume(value.volume);
  if (!volume) return null;
  if (
    (value.highPaise as number) < Math.max(value.openPaise as number, value.closePaise as number) ||
    (value.lowPaise as number) > Math.min(value.openPaise as number, value.closePaise as number)
  ) return null;
  const timestampMs = new Date(value.timestamp).getTime();
  if (timestampMs < expected.from * 1000 || timestampMs > expected.to * 1000) return null;

  return {
    exchange: expected.exchange,
    symbol: expected.symbol,
    currency: "INR",
    timestamp: value.timestamp,
    fetchedAt: value.fetchedAt,
    interval: expected.interval,
    openPaise: value.openPaise,
    highPaise: value.highPaise,
    lowPaise: value.lowPaise,
    closePaise: value.closePaise,
    volume,
    providerId: value.providerId,
    ...(value.providerInstrumentId === undefined ? {} : { providerInstrumentId: value.providerInstrumentId }),
    dataMode: value.dataMode,
    freshness: value.freshness,
  };
}

export function parseHistoricalCandles(value: unknown, expected: HistoricalCandleRequest): readonly HistoricalCandle[] | null {
  if (!Array.isArray(value)) return null;
  const candles: HistoricalCandle[] = [];
  let previousTimestamp = -1;
  let seriesProviderId: string | undefined;
  let seriesProviderInstrumentId: string | undefined;
  let seriesDataMode: HistoricalCandle["dataMode"] | undefined;
  for (const item of value) {
    const candle = parseCandle(item, expected);
    if (!candle) return null;
    const timestamp = new Date(candle.timestamp).getTime();
    if (
      timestamp <= previousTimestamp ||
      (seriesProviderId !== undefined && candle.providerId !== seriesProviderId) ||
      (seriesProviderInstrumentId !== undefined && candle.providerInstrumentId !== undefined &&
        candle.providerInstrumentId !== seriesProviderInstrumentId) ||
      (seriesDataMode !== undefined && candle.dataMode !== seriesDataMode)
    ) return null;
    previousTimestamp = timestamp;
    seriesProviderId ??= candle.providerId;
    seriesProviderInstrumentId ??= candle.providerInstrumentId;
    seriesDataMode ??= candle.dataMode;
    candles.push(candle);
  }
  return candles;
}

function validateCandleRequest(value: HistoricalCandleRequest): HistoricalCandleRequest {
  const instrument = normalizeInstrumentIdentity(value);
  if (!instrument) throw new MarketDataApiError("invalid_instrument", null);
  if (!isInterval(value.interval)) throw new MarketDataApiError("invalid_candle_interval", null);
  if (
    !Number.isSafeInteger(value.from) || !Number.isSafeInteger(value.to) || value.from < 0 || value.to <= value.from ||
    value.to > MAX_UNIX_TIMESTAMP_SECONDS
  ) throw new MarketDataApiError("invalid_candle_range", null);
  return { ...instrument, interval: value.interval, from: value.from, to: value.to };
}

function serverErrorCode(payload: unknown, status: number): MarketDataApiErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 429) return "provider_rate_limited";
  if (isRecord(payload) && typeof payload.error === "string" && API_ERROR_CODES.has(payload.error as MarketDataApiErrorCode)) {
    return payload.error as MarketDataApiErrorCode;
  }
  return "http_error";
}

async function requestJson(path: string, options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<unknown> {
  const fetcher = options.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(path, {
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    if (options.signal?.aborted) throw new DOMException("The request was aborted.", "AbortError");
    throw new MarketDataApiError("network_error", null);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    if (!response.ok) throw new MarketDataApiError(serverErrorCode(null, response.status), response.status);
    throw new MarketDataApiError("invalid_response", response.status);
  }
  if (!response.ok) throw new MarketDataApiError(serverErrorCode(payload, response.status), response.status);
  return payload;
}

export async function fetchMarketDataQuote(
  input: InstrumentIdentity,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<MarketDataQuote> {
  const instrument = normalizeInstrumentIdentity(input);
  if (!instrument) throw new MarketDataApiError("invalid_instrument", null);
  const query = new URLSearchParams({ exchange: instrument.exchange, symbol: instrument.symbol });
  const payload = await requestJson(`/api/market-data/quote?${query.toString()}`, options);
  const quote = parseMarketDataQuote(payload, instrument);
  if (!quote) throw new MarketDataApiError("invalid_response", 200);
  return quote;
}

export async function fetchMarketDataCandles(
  input: HistoricalCandleRequest,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<readonly HistoricalCandle[]> {
  const request = validateCandleRequest(input);
  const query = new URLSearchParams({
    exchange: request.exchange,
    symbol: request.symbol,
    interval: request.interval,
    from: String(request.from),
    to: String(request.to),
  });
  const payload = await requestJson(`/api/market-data/candles?${query.toString()}`, options);
  const candles = parseHistoricalCandles(payload, request);
  if (!candles) throw new MarketDataApiError("invalid_response", 200);
  return candles;
}

export function inclusiveUtcDateRange(fromDate: string, toDate: string): Readonly<{ from: number; to: number }> | null {
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!datePattern.test(fromDate) || !datePattern.test(toDate)) return null;
  const fromMs = Date.parse(`${fromDate}T00:00:00.000Z`);
  const toMs = Date.parse(`${toDate}T23:59:59.000Z`);
  if (
    !Number.isFinite(fromMs) || !Number.isFinite(toMs) ||
    new Date(fromMs).toISOString().slice(0, 10) !== fromDate ||
    new Date(toMs).toISOString().slice(0, 10) !== toDate || fromMs >= toMs
  ) return null;
  return { from: fromMs / 1000, to: toMs / 1000 };
}

export function marketDataErrorMessage(error: unknown): string {
  if (!(error instanceof MarketDataApiError)) return "We couldn't load market data. Please try again later.";
  if (error.code === "unauthorized") return "Your session has expired. Sign in again to view market data.";
  if (error.code === "market_data_entitlement_unverified") {
    return "Market data for this exchange is unavailable because provider access has not been verified.";
  }
  if (error.code === "provider_rate_limited") return "Market data is temporarily rate limited. Please try again later.";
  if (error.code === "invalid_candle_range" || error.code === "candle_range_too_large") {
    return "Choose a valid historical date range within the supported limit.";
  }
  if (error.code === "invalid_candle_interval" || error.code === "unsupported_candle_resolution") {
    return "That historical interval is not supported.";
  }
  if (error.code === "invalid_instrument" || error.code === "unsupported_instrument" ||
      error.code === "provider_mapping_not_found") return "Check the NSE/BSE exchange and stock symbol.";
  if (error.code === "quote_unavailable" || error.code === "candle_unavailable") {
    return "Market data is currently unavailable for this instrument or date range.";
  }
  if (error.code === "network_error") return "Couldn't connect to the market-data service. Check your connection and try again.";
  if (error.code === "invalid_response" || error.code === "provider_response_malformed") {
    return "The market-data service returned information that couldn't be verified.";
  }
  if (error.code === "http_error" && error.status !== null && error.status < 500) {
    return "The market-data request could not be completed. Check your selection and try again.";
  }
  return "Market data is temporarily unavailable. Please try again later.";
}

export function formatMarketTimestamp(value: string): string {
  return `${new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(value))} UTC`;
}

export function formatMarketVolume(value: number, unit: "SHARES"): string {
  return `${new Intl.NumberFormat("en-IN").format(value)} ${unit.toLowerCase()}`;
}
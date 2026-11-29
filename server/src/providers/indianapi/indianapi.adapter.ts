import {
  validateInstrumentIdentity,
  validateRawQuote,
  validateTimestamp,
} from "../../domain/market-data/index.js";
import type {
  HistoricalInterval,
  InstrumentIdentity,
  NormalizedQuote,
  ProviderCapabilityDescriptor,
} from "../../domain/market-data/market-data.types.js";
import type {
  IndianApiAdapterConfiguration,
  IndianApiAdapterError,
  IndianApiInstrumentMapping,
  IndianApiQuoteFieldPaths,
} from "./indianapi.types.js";

export type IndianApiAdapterResult<T> =
  | { success: true; value: T }
  | { success: false; error: IndianApiAdapterError };

export const INDIAN_API_PROVIDER_ID = "indianapi";
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_LENGTH = 2_000_000;
const PROTECTED_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const NON_QUOTE_TIMESTAMP_PATH_SEGMENTS = new Set([
  "statementdate",
  "enddate",
  "stocktechnicaldata",
  "peercompanylist",
  "companyprofile",
  "financialstatements",
  "news",
  "management",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFieldPath(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  const segments = value.trim().split(".");
  return segments.every((segment) => /^[A-Za-z_$][\w$]*$/.test(segment) && !PROTECTED_PATH_SEGMENTS.has(segment));
}

function isQuoteFieldPaths(value: unknown): value is IndianApiQuoteFieldPaths {
  if (!isRecord(value)) return false;
  if (!["open", "high", "low", "previousClose", "volume", "providerAt"]
    .every((field) => isFieldPath(value[field]))) return false;
  const timestampSegments = (value.providerAt as string).trim().toLowerCase().split(".");
  return !timestampSegments.some((segment) => NON_QUOTE_TIMESTAMP_PATH_SEGMENTS.has(segment));
}

function readPath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function parseJsonPreservingNumbers(text: string): unknown {
  let index = 0;
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

  function skipWhitespace(): void {
    while (text[index] === " " || text[index] === "\t" || text[index] === "\n" || text[index] === "\r") {
      index += 1;
    }
  }

  function parseString(): string {
    const start = index;
    index += 1;
    while (index < text.length) {
      const character = text[index]!;
      if (character === '"') {
        index += 1;
        return JSON.parse(text.slice(start, index)) as string;
      }
      if (character === "\\") index += 2;
      else index += 1;
    }
    throw new SyntaxError("Malformed JSON string.");
  }

  function parseValue(depth: number): unknown {
    if (depth > 128) throw new SyntaxError("JSON nesting is too deep.");
    skipWhitespace();
    const character = text[index];
    if (character === '"') return parseString();
    if (character === "{") {
      index += 1;
      skipWhitespace();
      const record = Object.create(null) as Record<string, unknown>;
      if (text[index] === "}") {
        index += 1;
        return record;
      }
      while (index < text.length) {
        skipWhitespace();
        if (text[index] !== '"') throw new SyntaxError("Malformed JSON object key.");
        const key = parseString();
        if (Object.prototype.hasOwnProperty.call(record, key)) throw new SyntaxError("Duplicate JSON object key.");
        skipWhitespace();
        if (text[index] !== ":") throw new SyntaxError("Malformed JSON object.");
        index += 1;
        record[key] = parseValue(depth + 1);
        skipWhitespace();
        if (text[index] === "}") {
          index += 1;
          return record;
        }
        if (text[index] !== ",") throw new SyntaxError("Malformed JSON object.");
        index += 1;
      }
      throw new SyntaxError("Unterminated JSON object.");
    }
    if (character === "[") {
      index += 1;
      skipWhitespace();
      const values: unknown[] = [];
      if (text[index] === "]") {
        index += 1;
        return values;
      }
      while (index < text.length) {
        values.push(parseValue(depth + 1));
        skipWhitespace();
        if (text[index] === "]") {
          index += 1;
          return values;
        }
        if (text[index] !== ",") throw new SyntaxError("Malformed JSON array.");
        index += 1;
      }
      throw new SyntaxError("Unterminated JSON array.");
    }
    if (character === "t" && text.slice(index, index + 4) === "true") {
      index += 4;
      return true;
    }
    if (character === "f" && text.slice(index, index + 5) === "false") {
      index += 5;
      return false;
    }
    if (character === "n" && text.slice(index, index + 4) === "null") {
      index += 4;
      return null;
    }
    numberPattern.lastIndex = index;
    const number = numberPattern.exec(text);
    if (number) {
      index = numberPattern.lastIndex;
      return number[0];
    }
    throw new SyntaxError("Malformed JSON value.");
  }

  const value = parseValue(0);
  skipWhitespace();
  if (index !== text.length) throw new SyntaxError("Unexpected trailing JSON data.");
  return value;
}

function decimalText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const decimal = value.trim();
    return /^\d+(?:\.\d+)?$/.test(decimal) ? decimal : undefined;
  }
  return undefined;
}

function exactVolume(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return undefined;
  const volume = Number(value.trim());
  return Number.isSafeInteger(volume) && volume >= 0 ? volume : undefined;
}

function validateMapping(value: unknown):
  | { success: true; mapping: IndianApiInstrumentMapping }
  | { success: false } {
  if (!isRecord(value)) return { success: false };
  const identity = validateInstrumentIdentity({ exchange: value.exchange, symbol: value.canonicalSymbol });
  const companyName = typeof value.companyName === "string" ? value.companyName.trim() : "";
  const providerTickerId = typeof value.providerTickerId === "string" ? value.providerTickerId.trim() : "";
  if (
    !identity.success ||
    companyName.length === 0 || companyName.length > 200 || /[\u0000-\u001f\u007f]/.test(companyName) ||
    providerTickerId.length === 0 || providerTickerId.length > 100 || /[\u0000-\u001f\u007f]/.test(providerTickerId)
  ) return { success: false };
  return {
    success: true,
    mapping: {
      exchange: identity.instrument.exchange,
      canonicalSymbol: identity.instrument.symbol,
      companyName,
      providerTickerId,
    },
  };
}

function resolveMapping(
  mappings: readonly unknown[],
  instrument: InstrumentIdentity,
): IndianApiAdapterResult<IndianApiInstrumentMapping> {
  if (!Array.isArray(mappings)) return { success: false, error: "malformed_mapping_configuration" };
  const instrumentOwners = new Map<string, string>();
  const providerIdOwners = new Map<string, string>();
  let resolved: IndianApiInstrumentMapping | undefined;
  for (const value of mappings) {
    const result = validateMapping(value);
    if (!result.success) return { success: false, error: "malformed_mapping_configuration" };
    const mapping = result.mapping;
    const key = JSON.stringify([mapping.exchange, mapping.canonicalSymbol]);
    const providerKey = JSON.stringify([mapping.exchange, mapping.providerTickerId]);
    const existing = instrumentOwners.get(key);
    if (existing !== undefined) {
      return { success: false, error: existing === mapping.providerTickerId
        ? "duplicate_mapping"
        : "mapping_configuration_conflict" };
    }
    const providerOwner = providerIdOwners.get(providerKey);
    if (providerOwner !== undefined && providerOwner !== key) {
      return { success: false, error: "provider_instrument_id_conflict" };
    }
    instrumentOwners.set(key, mapping.providerTickerId);
    providerIdOwners.set(providerKey, key);
    if (mapping.exchange === instrument.exchange && mapping.canonicalSymbol === instrument.symbol) {
      resolved = mapping;
    }
  }
  return resolved
    ? { success: true, value: resolved }
    : { success: false, error: "unsupported_instrument" };
}

function validBaseUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

export function normalizeIndianApiQuote(
  instrumentValue: unknown,
  response: unknown,
  fetchedAt: Date,
  configuration: IndianApiAdapterConfiguration,
): IndianApiAdapterResult<NormalizedQuote> {
  const instrumentResult = validateInstrumentIdentity(instrumentValue);
  if (!instrumentResult.success) return { success: false, error: "unsupported_instrument" };
  const instrument = instrumentResult.instrument;
  if (
    !configuration.quote ||
    !isQuoteFieldPaths(configuration.quote.fieldPaths) ||
    configuration.quote.providerTimestampSemanticsVerified !== true
  ) {
    return { success: false, error: "missing_quote_configuration" };
  }
  if (configuration.quote.dataMode !== "realtime" && configuration.quote.dataMode !== "delayed") {
    return { success: false, error: "provider_configuration_invalid" };
  }
  if (configuration.quote.dataMode === "realtime" && configuration.quote.realtimeEntitlementVerified !== true) {
    return { success: false, error: "entitlement_unverified" };
  }
  if (!isRecord(response)) return { success: false, error: "malformed_provider_response" };

  const mapping = resolveMapping(configuration.mappings, instrument);
  if (!mapping.success) return mapping;
  if (typeof response.tickerId !== "string" || response.tickerId.trim() !== mapping.value.providerTickerId) {
    return { success: false, error: "malformed_provider_response" };
  }
  if (!isRecord(response.currentPrice)) return { success: false, error: "malformed_provider_response" };
  const exchangePrice = decimalText(response.currentPrice[instrument.exchange]);
  const open = decimalText(readPath(response, configuration.quote.fieldPaths.open));
  const high = decimalText(readPath(response, configuration.quote.fieldPaths.high));
  const low = decimalText(readPath(response, configuration.quote.fieldPaths.low));
  const previousClose = decimalText(readPath(response, configuration.quote.fieldPaths.previousClose));
  const volume = exactVolume(readPath(response, configuration.quote.fieldPaths.volume));
  const providerTimestamp = validateTimestamp(readPath(response, configuration.quote.fieldPaths.providerAt));
  const fetched = validateTimestamp(fetchedAt);
  if (!fetched.success) return { success: false, error: "provider_configuration_invalid" };
  if (!exchangePrice || !open || !high || !low || !previousClose || volume === undefined || !providerTimestamp.success) {
    return { success: false, error: "quote_unavailable" };
  }

  const normalized = validateRawQuote({
    exchange: instrument.exchange,
    symbol: instrument.symbol,
    currency: "INR",
    lastTradedPrice: exchangePrice,
    open,
    high,
    low,
    previousClose,
    volume,
    volumeUnit: configuration.quote.volumeUnit,
    providerId: INDIAN_API_PROVIDER_ID,
    providerAt: providerTimestamp.timestamp,
    fetchedAt: fetched.timestamp,
    dataMode: configuration.quote.dataMode,
    freshness: "fresh",
  });
  return normalized.success
    ? { success: true, value: normalized.quote }
    : { success: false, error: "malformed_provider_response" };
}

export function createIndianApiMarketDataProvider(configuration: IndianApiAdapterConfiguration) {
  const mappings = Array.isArray(configuration.mappings)
    ? configuration.mappings.map(validateMapping)
    : [];
  const validMappings: IndianApiInstrumentMapping[] = [];
  for (const result of mappings) {
    if (result.success) validMappings.push(result.mapping);
  }
  const hasNseMapping = validMappings.some((mapping) => mapping.exchange === "NSE");
  const hasBseMapping = validMappings.some((mapping) => mapping.exchange === "BSE");
  const canQuote = configuration.configurationError === undefined && configuration.quote !== undefined;
  const capabilities: ProviderCapabilityDescriptor = Object.freeze({
    adapterImplementation: { quotes: true, candles: false, streaming: false },
    credentialsConfigured: typeof configuration.apiKey === "string" && configuration.apiKey.trim().length > 0,
    authenticationEvidence: "observed_for_single_request",
    exchangeCoverage: {
      nse: hasNseMapping ? "unverified" : "unsupported",
      bse: hasBseMapping ? "unverified" : "unsupported",
    },
    mappingConfidence: validMappings.length > 0 ? "explicit_but_unverified" : "unavailable",
    timestampSemantics: canQuote ? "operator_attested" : "unavailable",
    timestampFreshness: canQuote ? "not_attested" : "unavailable",
    rateLimits: "unknown",
    providerAvailability: configuration.configurationError !== undefined
      ? "disabled"
      : typeof configuration.apiKey === "string" && configuration.apiKey.trim() && validBaseUrl(configuration.baseUrl)
        ? "configured"
        : "unconfigured",
    entitlement: configuration.quote === undefined
      ? "not_configured"
      : configuration.quote.dataMode === "realtime" && configuration.quote.realtimeEntitlementVerified
        ? "operator_attested"
        : "unverified",
    quotes: canQuote && (hasNseMapping || hasBseMapping) ? "conditionally_available" : "unsupported",
    candles: "unsupported",
    streaming: "unsupported",
    nse: canQuote && hasNseMapping ? "conditionally_available" : "unsupported",
    bse: canQuote && hasBseMapping ? "conditionally_available" : "unsupported",
    instrumentMapping: validMappings.length > 0 ? "explicit_per_instrument" : "unavailable",
    sourceTimestamp: canQuote ? "operator_attestation_required" : "unavailable",
    marketDepth: "unsupported",
  });

  return Object.freeze({
    providerId: INDIAN_API_PROVIDER_ID,
    capabilities,
    async fetchQuote(instrumentValue: InstrumentIdentity): Promise<IndianApiAdapterResult<NormalizedQuote>> {
      if (configuration.configurationError) {
        return { success: false, error: configuration.configurationError };
      }
      if (typeof configuration.apiKey !== "string" || !configuration.apiKey.trim()) {
        return { success: false, error: "missing_token" };
      }
      const instrument = validateInstrumentIdentity(instrumentValue);
      if (!instrument.success) return { success: false, error: "unsupported_instrument" };
      if (
        !configuration.quote ||
        !isQuoteFieldPaths(configuration.quote.fieldPaths) ||
        configuration.quote.providerTimestampSemanticsVerified !== true
      ) {
        return { success: false, error: "missing_quote_configuration" };
      }
      if (configuration.quote.dataMode !== "realtime" && configuration.quote.dataMode !== "delayed") {
        return { success: false, error: "provider_configuration_invalid" };
      }
      if (configuration.quote.dataMode === "realtime" && configuration.quote.realtimeEntitlementVerified !== true) {
        return { success: false, error: "entitlement_unverified" };
      }
      const mapping = resolveMapping(configuration.mappings, instrument.instrument);
      if (!mapping.success) return mapping;
      const baseUrl = validBaseUrl(configuration.baseUrl);
      if (!baseUrl) return { success: false, error: "provider_configuration_invalid" };
      const timeoutMs = configuration.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
        return { success: false, error: "provider_configuration_invalid" };
      }

      const url = new URL("/stock", baseUrl);
      url.searchParams.set("name", mapping.value.companyName);
      let response: Response;
      try {
        response = await (configuration.fetchImpl ?? fetch)(url, {
          method: "GET",
          redirect: "error",
          headers: {
            Accept: "application/json",
            "X-Api-Key": configuration.apiKey.trim(),
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : "";
        return { success: false, error: errorName === "AbortError" || errorName === "TimeoutError"
          ? "provider_timeout"
          : "provider_unavailable" };
      }
      if (response.status === 401 || response.status === 403) {
        return { success: false, error: "provider_authentication_error" };
      }
      if (response.status === 429) return { success: false, error: "provider_rate_limited" };
      if (response.status === 408 || response.status === 504) return { success: false, error: "provider_timeout" };
      if (!response.ok) {
        return { success: false, error: response.status >= 500 ? "provider_unavailable" : "provider_http_error" };
      }
      const contentLength = response.headers.get("content-length");
      if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_RESPONSE_LENGTH) {
        return { success: false, error: "malformed_provider_response" };
      }

      let responseText: string;
      try {
        responseText = await response.text();
      } catch (error) {
        const errorName = error instanceof Error ? error.name : "";
        return { success: false, error: errorName === "AbortError" || errorName === "TimeoutError"
          ? "provider_timeout"
          : "provider_unavailable" };
      }
      if (!responseText.trim() || responseText.length > MAX_RESPONSE_LENGTH) {
        return { success: false, error: "malformed_provider_response" };
      }
      let responseBody: unknown;
      try {
        responseBody = parseJsonPreservingNumbers(responseText);
      } catch {
        return { success: false, error: "malformed_provider_response" };
      }

      let fetchedAt: Date;
      try {
        fetchedAt = (configuration.clock ?? (() => new Date()))();
      } catch {
        return { success: false, error: "provider_configuration_invalid" };
      }
      return normalizeIndianApiQuote(instrument.instrument, responseBody, fetchedAt, configuration);
    },
    async fetchCandles(
      _instrument: InstrumentIdentity,
      _interval: HistoricalInterval,
      _range: Readonly<{ from: number; to: number }>,
    ) {
      return { success: false as const, error: "candle_unavailable" as const };
    },
  });
}

export function parseIndianApiInstrumentMappings(
  value: string | undefined,
): { success: true; mappings: readonly IndianApiInstrumentMapping[] } | { success: false } {
  if (value === undefined || value.trim() === "") return { success: true, mappings: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { success: false };
  }
  if (!Array.isArray(parsed)) return { success: false };
  const mappings: IndianApiInstrumentMapping[] = [];
  for (const item of parsed) {
    const mapping = validateMapping(item);
    if (!mapping.success) return { success: false };
    mappings.push(mapping.mapping);
  }
  const normalized = new Set<string>();
  for (const mapping of mappings) {
    const key = JSON.stringify([mapping.exchange, mapping.canonicalSymbol]);
    if (normalized.has(key)) return { success: false };
    normalized.add(key);
  }
  return { success: true, mappings };
}

export function parseIndianApiQuoteConfiguration(
  fieldPathsValue: string | undefined,
  dataModeValue: string | undefined,
  realtimeEntitlementVerifiedValue: string | undefined,
  volumeUnitValue: string | undefined,
  providerTimestampSemanticsVerifiedValue: string | undefined,
) {
  const hasFieldPaths = Boolean(fieldPathsValue?.trim());
  const hasDataMode = Boolean(dataModeValue?.trim());
  const hasVolumeUnit = Boolean(volumeUnitValue?.trim());
  if (!hasFieldPaths && !hasDataMode && !hasVolumeUnit) return { success: true as const, quote: undefined };
  if (
    !hasFieldPaths ||
    !hasDataMode ||
    volumeUnitValue?.trim() !== "SHARES" ||
    providerTimestampSemanticsVerifiedValue?.trim() !== "true"
  ) {
    return { success: false as const };
  }
  let fieldPaths: unknown;
  try {
    fieldPaths = JSON.parse(fieldPathsValue);
  } catch {
    return { success: false as const };
  }
  if (!isQuoteFieldPaths(fieldPaths)) return { success: false as const };
  const dataMode = dataModeValue.trim();
  if (dataMode !== "realtime" && dataMode !== "delayed") return { success: false as const };
  return {
    success: true as const,
    quote: {
      fieldPaths,
      volumeUnit: "SHARES" as const,
      dataMode,
      realtimeEntitlementVerified: realtimeEntitlementVerifiedValue?.trim() === "true",
      providerTimestampSemanticsVerified: true,
    },
  };
}
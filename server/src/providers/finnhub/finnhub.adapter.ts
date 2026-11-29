import {
  resolveProviderInstrument,
  classifyHistoricalFreshness,
  isHistoricalInterval,
  isValidHistoricalRange,
  validateRawHistoricalCandle,
  validateRawQuote,
  validateTimestamp,
  type RawHistoricalCandleInput,
  type RawQuoteInput,
} from "../../domain/market-data/index.js";
import type {
  DataMode,
  HistoricalCandle,
  HistoricalInterval,
  NormalizedQuote,
  ProviderCapabilityDescriptor,
} from "../../domain/market-data/market-data.types.js";
import type {
  FinnhubAdapterConfiguration,
  FinnhubAdapterError,
  FinnhubCandleResponse,
  FinnhubEntitlement,
  FinnhubInstrument,
  FinnhubQuoteResponse,
  FinnhubTimestampUnit,
} from "./finnhub.types.js";

export type FinnhubAdapterResult<T> =
  | { success: true; value: T }
  | { success: false; error: FinnhubAdapterError };

const FINNHUB_PROVIDER_ID = "finnhub";
const REQUEST_TIMEOUT_MS = 8_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactNumericString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^-?\d+(?:\.\d*)?$/.test(trimmed) ? trimmed : undefined;
  }
  return undefined;
}

function isFinnhubTimestampUnit(value: unknown): value is FinnhubTimestampUnit {
  return value === "unix_seconds" || value === "unix_milliseconds";
}

function entitlementSupports(
  entitlement: FinnhubEntitlement,
  exchange: "NSE" | "BSE",
  capability: "quote" | "historical",
  dataMode: string,
  verifiedAccountPlan?: string,
): boolean {
  try {
    if (
      typeof entitlement !== "object" ||
      entitlement === null ||
      Array.isArray(entitlement)
    ) return false;
    if (entitlement.status !== "verified") return false;
    if (typeof entitlement.sourceUrl !== "string") return false;
    const sourceUrl = new URL(entitlement.sourceUrl);
    if (
      sourceUrl.protocol !== "https:" ||
      !["finnhub.io", "www.finnhub.io", "docs.finnhub.io"].includes(sourceUrl.hostname)
    ) return false;
    if (typeof entitlement.verifiedBy !== "string" || entitlement.verifiedBy.trim().length === 0) return false;
    if (typeof entitlement.accountPlan !== "string" || entitlement.accountPlan.trim().length === 0) return false;
    if (!validateTimestamp(entitlement.verifiedAt).success) return false;
    const identityMatches = (
      entitlement.exchange === exchange &&
      entitlement.capability === capability &&
      entitlement.dataMode === dataMode
    );
    if (!identityMatches) return false;
    if (capability === "quote") {
      return dataMode === "realtime" || dataMode === "delayed";
    }
    if (dataMode !== "realtime" && dataMode !== "delayed" && dataMode !== "end_of_day") {
      return false;
    }

    const evidence = entitlement as FinnhubEntitlement & {
      supportedIntervals?: unknown;
      accountPlan?: unknown;
    };
    return typeof verifiedAccountPlan === "string" && verifiedAccountPlan.trim().length > 0 &&
      typeof evidence.accountPlan === "string" &&
      evidence.accountPlan.trim() === verifiedAccountPlan.trim() &&
      Array.isArray(evidence.supportedIntervals) &&
      evidence.supportedIntervals.length > 0 &&
      evidence.supportedIntervals.every(isHistoricalInterval) &&
      new Set(evidence.supportedIntervals).size === evidence.supportedIntervals.length;
  } catch {
    return false;
  }
}

function verifiedHistoricalIntervals(
  entitlement: FinnhubEntitlement,
): readonly HistoricalInterval[] | undefined {
  if (typeof entitlement !== "object" || entitlement === null || Array.isArray(entitlement)) {
    return undefined;
  }
  const intervals = (entitlement as FinnhubEntitlement & { supportedIntervals?: unknown }).supportedIntervals;
  return Array.isArray(intervals) && intervals.every(isHistoricalInterval)
    ? intervals
    : undefined;
}

function providerTimestamp(
  value: unknown,
  unit: FinnhubTimestampUnit,
): Date | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return undefined;
  const milliseconds =
    unit === "unix_seconds"
      ? BigInt(value.trim()) * 1000n
      : BigInt(value.trim());
  if (milliseconds > BigInt(Number.MAX_SAFE_INTEGER) || milliseconds < 0n) {
    return undefined;
  }
  const date = new Date(Number(milliseconds));
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function providerTimestampRaw(
  value: unknown,
  unit: FinnhubTimestampUnit,
): string | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return undefined;
  const milliseconds =
    unit === "unix_seconds"
      ? BigInt(value.trim()) * 1000n
      : BigInt(value.trim());
  if (milliseconds > BigInt(Number.MAX_SAFE_INTEGER) || milliseconds < 0n) {
    return undefined;
  }
  const date = new Date(Number(milliseconds));
  return Number.isFinite(date.getTime())
    ? date.toISOString()
    : undefined;
}

function skipJsonString(text: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    if (escaped) escaped = false;
    else if (text[index] === "\\") escaped = true;
    else if (text[index] === "\"") return index + 1;
  }
  return -1;
}

function skipJsonComposite(text: string, start: number): number {
  const stack: string[] = [text[start]];
  let inString = false;
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") inString = true;
    else if (character === "{" || character === "[") stack.push(character);
    else if (character === "}" || character === "]") {
      stack.pop();
      if (stack.length === 0) return index + 1;
    }
  }
  return -1;
}

type TopLevelJsonValue =
  | { found: true; duplicate: false; raw: string }
  | { found: true; duplicate: true; raw: undefined }
  | { found: false; duplicate: false; raw: undefined };

function hasDuplicateTopLevelJsonKeys(text: string): boolean {
  if (text.trim()[0] !== "{") return false;
  let index = 1;
  const keys = new Set<string>();
  while (index < text.length) {
    while (/\s/.test(text[index] ?? "") || text[index] === ",") index += 1;
    if (text[index] === "}") break;
    if (text[index] !== "\"") return false;
    const keyEnd = skipJsonString(text, index);
    if (keyEnd < 0) return false;
    let key: string;
    try {
      key = JSON.parse(text.slice(index, keyEnd));
    } catch {
      return false;
    }
    if (keys.has(key)) return true;
    keys.add(key);
    index = keyEnd;
    while (/\s/.test(text[index] ?? "")) index += 1;
    if (text[index] !== ":") return false;
    index += 1;
    while (/\s/.test(text[index] ?? "")) index += 1;
    if (text[index] === "[" || text[index] === "{") {
      index = skipJsonComposite(text, index);
      if (index < 0) return false;
    } else if (text[index] === "\"") {
      index = skipJsonString(text, index);
      if (index < 0) return false;
    } else {
      while (index < text.length && text[index] !== "," && text[index] !== "}") index += 1;
    }
  }
  return false;
}

function extractTopLevelJsonValue(text: string, key: string): TopLevelJsonValue {
  if (text.trim()[0] !== "{") return { found: false, duplicate: false, raw: undefined };
  let index = 1;
  let found = false;
  let raw: string | undefined;
  while (index < text.length) {
    while (/\s/.test(text[index] ?? "") || text[index] === ",") index += 1;
    if (text[index] === "}") break;
    if (text[index] !== "\"") return { found: false, duplicate: false, raw: undefined };
    const keyEnd = skipJsonString(text, index);
    if (keyEnd < 0) return { found: false, duplicate: false, raw: undefined };
    let propertyKey: string;
    try {
      propertyKey = JSON.parse(text.slice(index, keyEnd));
    } catch {
      return { found: false, duplicate: false, raw: undefined };
    }

    index = keyEnd;
    while (/\s/.test(text[index] ?? "")) index += 1;
    if (text[index] !== ":") return { found: false, duplicate: false, raw: undefined };
    index += 1;
    while (/\s/.test(text[index] ?? "")) index += 1;
    const valueStart = index;
    let valueEnd: number;
    if (text[index] === "[" || text[index] === "{") {
      valueEnd = skipJsonComposite(text, index);
      if (valueEnd < 0) return { found: false, duplicate: false, raw: undefined };
    } else if (text[index] === "\"") {
      valueEnd = skipJsonString(text, index);
      if (valueEnd < 0) return { found: false, duplicate: false, raw: undefined };
    } else {
      valueEnd = index;
      while (valueEnd < text.length && text[valueEnd] !== "," && text[valueEnd] !== "}") {
        valueEnd += 1;
      }
    }
    if (propertyKey === key) {
      if (found) return { found: true, duplicate: true, raw: undefined };
      found = true;
      raw = text.slice(valueStart, valueEnd).trim();
    }
    index = valueEnd;
  }
  return found
    ? (raw !== undefined
        ? { found: true, duplicate: false, raw }
        : { found: false, duplicate: false, raw: undefined })
    : { found: false, duplicate: false, raw: undefined };
}

function extractExactJsonStringOrNumber(text: string, key: string): string | undefined {
  const extracted = extractTopLevelJsonValue(text, key);
  if (!extracted.found || extracted.duplicate || extracted.raw === undefined) return undefined;
  if (extracted.raw.startsWith("\"")) {
    try {
      const parsed = JSON.parse(extracted.raw);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(extracted.raw)
    ? extracted.raw
    : undefined;
}

function extractExactJsonArray(text: string, key: string): string[] | undefined {
  const extracted = extractTopLevelJsonValue(text, key);
  if (!extracted.found || extracted.duplicate || extracted.raw === undefined) return undefined;
  if (!extracted.raw.startsWith("[")) return undefined;
  const values: string[] = [];
  const inner = extracted.raw.slice(1, -1);
  let index = 0;
  while (index < inner.length) {
    while (/\s/.test(inner[index] ?? "") || inner[index] === ",") index += 1;
    if (index >= inner.length) break;
    let end = index;
    if (inner[index] === "\"") {
      end = skipJsonString(inner, index);
      if (end < 0) return undefined;
      try {
        const parsed = JSON.parse(inner.slice(index, end));
        if (typeof parsed !== "string") return undefined;
        values.push(parsed);
      } catch {
        return undefined;
      }
    } else {
      while (end < inner.length && inner[end] !== ",") end += 1;
      const raw = inner.slice(index, end).trim();
      if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
        return undefined;
      }
      values.push(raw);
    }
    index = end;
  }
  return values;
}

function parseFinnhubJsonText(text: string): unknown {
  let parsed: unknown;
  if (hasDuplicateTopLevelJsonKeys(text)) return undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return parsed;

  for (const key of ["c", "h", "l", "o", "pc", "t", "v"]) {
    const exact = extractExactJsonStringOrNumber(text, key);
    const topLevel = extractTopLevelJsonValue(text, key);
    if (topLevel.found && topLevel.duplicate) parsed[key] = undefined;
    else if (exact !== undefined) parsed[key] = exact;
  }
  for (const key of ["c", "h", "l", "o", "t", "v"]) {
    const exactValues = extractExactJsonArray(text, key);
    if (exactValues !== undefined) parsed[key] = exactValues;
  }
  return parsed;
}

export function normalizeFinnhubQuote(
  instrument: FinnhubInstrument,
  response: unknown,
  fetchedAt: Date,
  configuration: FinnhubAdapterConfiguration,
): FinnhubAdapterResult<NormalizedQuote> {
  if (!configuration.quote) {
    return { success: false, error: "missing_quote_configuration" };
  }
  if (!isRecord(response)) {
    return { success: false, error: "malformed_provider_response" };
  }
  const quote = response as FinnhubQuoteResponse & Record<string, unknown>;
  const mapping = resolveProviderInstrument(
    configuration.mappings,
    FINNHUB_PROVIDER_ID,
    instrument.exchange,
    instrument.symbol,
  );
  if (!mapping.success) {
    if (
      mapping.error === "duplicate_mapping" ||
      mapping.error === "mapping_configuration_conflict" ||
      mapping.error === "provider_instrument_id_conflict"
    ) return { success: false, error: mapping.error };
    if (mapping.error === "malformed_mapping_configuration") {
      return { success: false, error: "malformed_mapping_configuration" };
    }
    return { success: false, error: "unsupported_instrument" };
  }
  if (
    !entitlementSupports(
      configuration.quote.entitlement,
      instrument.exchange,
      "quote",
      configuration.quote.dataMode,
    )
  ) {
    return { success: false, error: "entitlement_unverified" };
  }

  const providerAt =
    providerTimestampRaw(quote.t, configuration.quote.providerTimestampUnit);
  const fetched = validateTimestamp(fetchedAt);
  if (!fetched.success) return { success: false, error: "quote_unavailable" };

  const c = exactNumericString(quote.c);
  const o = exactNumericString(quote.o);
  const h = exactNumericString(quote.h);
  const l = exactNumericString(quote.l);
  const pc = exactNumericString(quote.pc);

  if (
    c === undefined ||
    o === undefined ||
    h === undefined ||
    l === undefined ||
    pc === undefined ||
    providerAt === undefined ||
    exactNumericString(quote.v) === undefined
  ) {
    const rawUnavailable: RawQuoteInput = {
      exchange: instrument.exchange,
      symbol: instrument.symbol,
      currency: "INR",
      providerId: FINNHUB_PROVIDER_ID,
      providerAt: null,
      fetchedAt: fetched.timestamp,
      dataMode: configuration.quote.dataMode,
      freshness: "unavailable",
      lastTradedPricePaise: null,
      openPaise: null,
      highPaise: null,
      lowPaise: null,
      previousClosePaise: null,
    };
    const unavailable = validateRawQuote(rawUnavailable);
    return unavailable.success
      ? { success: true, value: unavailable.quote }
      : { success: false, error: "quote_unavailable" };
  }

  const volume = exactNumericString(quote.v);
  if (volume === undefined) {
    return { success: false, error: "quote_unavailable" };
  }
  const volumeNumber = Number(volume);
  if (!Number.isSafeInteger(volumeNumber) || volumeNumber < 0) {
    return { success: false, error: "quote_unavailable" };
  }

  const rawQuote: RawQuoteInput = {
    exchange: instrument.exchange,
    symbol: instrument.symbol,
    currency: "INR",
    lastTradedPrice: c,
    open: o,
    high: h,
    low: l,
    previousClose: pc,
    volume: volumeNumber,
    volumeUnit: configuration.quote.volumeUnit,
    providerId: FINNHUB_PROVIDER_ID,
    providerAt,
    fetchedAt: fetched.timestamp,
    dataMode: configuration.quote.dataMode,
    freshness: configuration.quote.freshness,
  };
  const normalized = validateRawQuote(rawQuote);
  return normalized.success
    ? { success: true, value: normalized.quote }
    : { success: false, error: "quote_unavailable" };
}

export function normalizeFinnhubCandles(
  instrument: FinnhubInstrument,
  interval: HistoricalInterval,
  response: unknown,
  configuration: FinnhubAdapterConfiguration,
  fetchedAt = new Date(),
): FinnhubAdapterResult<readonly HistoricalCandle[]> {
  if (!configuration.candle) {
    return { success: false, error: "missing_candle_configuration" };
  }
  if (!isHistoricalInterval(interval)) {
    return { success: false, error: "unsupported_candle_resolution" };
  }
  if (
    !isFinnhubTimestampUnit(configuration.candle.providerTimestampUnit) ||
    configuration.candle.volumeUnit !== "SHARES" ||
    (configuration.candle.dataMode !== "realtime" &&
      configuration.candle.dataMode !== "delayed" &&
      configuration.candle.dataMode !== "end_of_day")
  ) return { success: false, error: "provider_configuration_invalid" };
  if (!isRecord(response)) {
    return { success: false, error: "malformed_provider_response" };
  }
  const candle = response as FinnhubCandleResponse & Record<string, unknown>;
  if (candle.s === "no_data") return { success: false, error: "candle_unavailable" };
  if (candle.s !== "ok") return { success: false, error: "malformed_provider_response" };

  const mapping = resolveProviderInstrument(
    configuration.mappings,
    FINNHUB_PROVIDER_ID,
    instrument.exchange,
    instrument.symbol,
  );
  if (!mapping.success) {
    if (
      mapping.error === "duplicate_mapping" ||
      mapping.error === "mapping_configuration_conflict" ||
      mapping.error === "provider_instrument_id_conflict"
    ) return { success: false, error: mapping.error };
    if (mapping.error === "malformed_mapping_configuration") {
      return { success: false, error: "malformed_mapping_configuration" };
    }
    return { success: false, error: "unsupported_instrument" };
  }
  if (
    !entitlementSupports(
      configuration.candle.entitlement,
      instrument.exchange,
      "historical",
      configuration.candle.dataMode,
      configuration.candle.verifiedAccountPlan,
    )
  ) {
    return { success: false, error: "entitlement_unverified" };
  }

  if (!verifiedHistoricalIntervals(configuration.candle.entitlement)?.includes(interval)) {
    return { success: false, error: "unsupported_candle_resolution" };
  }

  if (!isRecord(configuration.candle.resolutionMap)) {
    return { success: false, error: "provider_configuration_invalid" };
  }
  const resolution = configuration.candle.resolutionMap[interval];
  if (typeof resolution !== "string" || resolution.trim().length === 0) {
    return { success: false, error: "unsupported_candle_resolution" };
  }

  const opens = candle.o;
  const highs = candle.h;
  const lows = candle.l;
  const closes = candle.c;
  const timestamps = candle.t;
  const volumes = candle.v;
  if (
    !Array.isArray(opens) ||
    !Array.isArray(highs) ||
    !Array.isArray(lows) ||
    !Array.isArray(closes) ||
    !Array.isArray(timestamps) ||
    !Array.isArray(volumes) ||
    opens.length !== highs.length ||
    opens.length !== lows.length ||
    opens.length !== closes.length ||
    opens.length !== timestamps.length ||
    opens.length !== volumes.length
  ) {
    return { success: false, error: "malformed_provider_response" };
  }
  if (opens.length === 0) return { success: false, error: "candle_unavailable" };

  const normalized: HistoricalCandle[] = [];
  for (let index = 0; index < opens.length; index += 1) {
    const timestamp = providerTimestamp(
      timestamps[index],
      configuration.candle.providerTimestampUnit,
    );
    if (timestamp === undefined) return { success: false, error: "malformed_provider_response" };

    const open = exactNumericString(opens[index]);
    const high = exactNumericString(highs[index]);
    const low = exactNumericString(lows[index]);
    const close = exactNumericString(closes[index]);
    const volume = exactNumericString(volumes[index]);
    if (
      open === undefined ||
      high === undefined ||
      low === undefined ||
      close === undefined ||
      volume === undefined
    ) {
      return { success: false, error: "malformed_provider_response" };
    }

    if (!/^\d+$/.test(volume)) {
      return { success: false, error: "malformed_provider_response" };
    }
    const volumeNumber = Number(volume);
    if (!Number.isSafeInteger(volumeNumber) || volumeNumber < 0) {
      return { success: false, error: "malformed_provider_response" };
    }

    const rawCandle: RawHistoricalCandleInput = {
      exchange: instrument.exchange,
      symbol: instrument.symbol,
      currency: "INR",
      timestamp: timestamp.toISOString(),
      fetchedAt: fetchedAt.toISOString(),
      interval,
      open,
      high,
      low,
      close,
      volume: volumeNumber,
      volumeUnit: configuration.candle.volumeUnit,
      providerId: FINNHUB_PROVIDER_ID,
      providerInstrumentId: mapping.providerInstrumentId,
      dataMode: configuration.candle.dataMode,
      freshness: classifyHistoricalFreshness(timestamp, fetchedAt),
    };
    const normalizedCandle = validateRawHistoricalCandle(rawCandle);
    if (!normalizedCandle.success) return { success: false, error: "malformed_provider_response" };
    normalized.push(normalizedCandle.candle);
  }

  return { success: true, value: normalized };
}

export type FinnhubAdapter = Readonly<{
  readonly providerId: "finnhub";
  readonly capabilities: ProviderCapabilityDescriptor;
  normalizeQuote(
    instrument: FinnhubInstrument,
    response: unknown,
    fetchedAt: Date,
  ): FinnhubAdapterResult<NormalizedQuote>;
  normalizeCandles(
    instrument: FinnhubInstrument,
    interval: HistoricalInterval,
    response: unknown,
    fetchedAt?: Date,
  ): FinnhubAdapterResult<readonly HistoricalCandle[]>;
  fetchQuote(
    instrument: FinnhubInstrument,
  ): Promise<FinnhubAdapterResult<NormalizedQuote>>;
  getVerifiedQuoteModes(
    instrument: FinnhubInstrument,
  ): FinnhubAdapterResult<readonly DataMode[]>;
  fetchQuoteForMode(
    instrument: FinnhubInstrument,
    dataMode: DataMode,
  ): Promise<FinnhubAdapterResult<NormalizedQuote>>;
  fetchCandles(
    instrument: FinnhubInstrument,
    interval: HistoricalInterval,
    range: Readonly<{ from: number; to: number }>,
  ): Promise<FinnhubAdapterResult<readonly HistoricalCandle[]>>;
}>;

export function createFinnhubAdapter(
  configuration: FinnhubAdapterConfiguration,
  fetcher: typeof fetch,
): FinnhubAdapter {
  if (typeof fetcher !== "function") {
    throw new TypeError("A fetch implementation must be explicitly injected.");
  }
  async function request(path: string, parameters: Record<string, string>) {
    if (typeof configuration.token !== "string") {
      return { success: false as const, error: "provider_configuration_invalid" as const };
    }
    if (!configuration.token.trim()) {
      return { success: false as const, error: "missing_token" as const };
    }
    if (typeof configuration.baseUrl !== "string" || configuration.baseUrl.trim().length === 0) {
      return { success: false as const, error: "provider_configuration_invalid" as const };
    }
    let url: URL;
    try {
      const baseUrl = configuration.baseUrl.endsWith("/")
        ? configuration.baseUrl
        : `${configuration.baseUrl}/`;
      url = new URL(path.replace(/^\//, ""), baseUrl);
    } catch {
      return { success: false as const, error: "provider_configuration_invalid" as const };
    }
    for (const [key, value] of Object.entries(parameters)) {
      url.searchParams.set(key, value);
    }
    let response: Response;
    try {
      response = await fetcher(url, {
        cache: "no-store",
        headers: { accept: "application/json", "X-Finnhub-Token": configuration.token },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        return { success: false as const, error: "provider_timeout" as const };
      }
      return { success: false as const, error: "provider_http_error" as const };
    }
    if (response.status === 429) {
      return { success: false as const, error: "provider_rate_limited" as const };
    }
    if (response.status === 401 || response.status === 403) {
      return { success: false as const, error: "provider_authentication_error" as const };
    }
    if (!response.ok) {
      return { success: false as const, error: "provider_http_error" as const };
    }
    let payload: unknown;
    try {
      payload = parseFinnhubJsonText(await response.text());
      if (payload === undefined) {
        return { success: false as const, error: "malformed_provider_response" as const };
      }
    } catch {
      return { success: false as const, error: "malformed_provider_response" as const };
    }
    return { success: true as const, payload };
  }

  function resolveInstrument(instrument: FinnhubInstrument) {
    return resolveProviderInstrument(
      configuration.mappings,
      FINNHUB_PROVIDER_ID,
      instrument.exchange,
      instrument.symbol,
    );
  }

  function verifiedQuoteConfiguration(
    instrument: FinnhubInstrument,
    dataMode: DataMode,
  ) {
    return [configuration.quote, configuration.quoteFallback].find((quoteConfiguration) =>
      quoteConfiguration?.dataMode === dataMode &&
      entitlementSupports(
        quoteConfiguration.entitlement,
        instrument.exchange,
        "quote",
        dataMode,
      ),
    );
  }

  function getVerifiedQuoteModes(
    instrument: FinnhubInstrument,
  ): FinnhubAdapterResult<readonly DataMode[]> {
    if (!configuration.quote && !configuration.quoteFallback) {
      return { success: false, error: "missing_quote_configuration" };
    }
    const mapping = resolveInstrument(instrument);
    if (!mapping.success) {
      if (mapping.error === "unsupported_instrument") {
        return { success: false, error: "unsupported_instrument" };
      }
      if (
        mapping.error === "duplicate_mapping" ||
        mapping.error === "mapping_configuration_conflict" ||
        mapping.error === "provider_instrument_id_conflict"
      ) return { success: false, error: mapping.error };
      return { success: false, error: "malformed_mapping_configuration" };
    }

    const modes = ( [configuration.quote, configuration.quoteFallback] as const )
      .filter((quoteConfiguration): quoteConfiguration is NonNullable<typeof quoteConfiguration> =>
        quoteConfiguration !== undefined &&
        (quoteConfiguration.dataMode === "realtime" || quoteConfiguration.dataMode === "delayed") &&
        entitlementSupports(
          quoteConfiguration.entitlement,
          instrument.exchange,
          "quote",
          quoteConfiguration.dataMode,
        ),
      )
      .map((quoteConfiguration) => quoteConfiguration.dataMode);
    const uniqueModes = [...new Set(modes)];
    return uniqueModes.length > 0
      ? { success: true, value: uniqueModes }
      : { success: false, error: "entitlement_unverified" };
  }

  async function fetchQuoteWithConfiguration(
    instrument: FinnhubInstrument,
    quoteConfiguration: FinnhubAdapterConfiguration["quote"],
  ): Promise<FinnhubAdapterResult<NormalizedQuote>> {
    if (!quoteConfiguration) {
      return { success: false, error: "missing_quote_configuration" };
    }
    const mapping = resolveInstrument(instrument);
    if (!mapping.success) {
      if (mapping.error === "unsupported_instrument") {
        return { success: false, error: "unsupported_instrument" };
      }
      if (
        mapping.error === "duplicate_mapping" ||
        mapping.error === "mapping_configuration_conflict" ||
        mapping.error === "provider_instrument_id_conflict"
      ) return { success: false, error: mapping.error };
      return { success: false, error: "malformed_mapping_configuration" };
    }
    if (
      !entitlementSupports(
        quoteConfiguration.entitlement,
        instrument.exchange,
        "quote",
        quoteConfiguration.dataMode,
      )
    ) return { success: false, error: "entitlement_unverified" };

    const requestResult = await request("/quote", {
      symbol: mapping.providerInstrumentId,
    });
    if (!requestResult.success) return requestResult;
    return normalizeFinnhubQuote(
      instrument,
      requestResult.payload,
      new Date(),
      { ...configuration, quote: quoteConfiguration },
    );
  }

  function conditionalCapabilities(exchange: "NSE" | "BSE"): Readonly<{
    quote: boolean;
    candles: boolean;
  }> {
    const hasMapping = configuration.mappings.some((mapping) =>
      mapping.exchange === exchange &&
      resolveProviderInstrument(configuration.mappings, {
        exchange,
        symbol: mapping.canonicalSymbol,
      }).success,
    );
    if (!hasMapping) return { quote: false, candles: false };
    const quoteAvailable = [configuration.quote, configuration.quoteFallback].some((quote) =>
      quote !== undefined &&
      entitlementSupports(quote.entitlement, exchange, "quote", quote.dataMode),
    );
    const candle = configuration.candle;
    const candleAvailable = candle !== undefined &&
      entitlementSupports(candle.entitlement, exchange, "historical", candle.dataMode, candle.verifiedAccountPlan) &&
      (verifiedHistoricalIntervals(candle.entitlement) ?? []).some((interval) =>
        isRecord(candle.resolutionMap) &&
        typeof candle.resolutionMap[interval] === "string" &&
        candle.resolutionMap[interval]!.trim().length > 0,
      );
    return { quote: quoteAvailable, candles: candleAvailable };
  }
  const nse = conditionalCapabilities("NSE");
  const bse = conditionalCapabilities("BSE");
  const quoteAvailable = nse.quote || bse.quote;
  const candleAvailable = nse.candles || bse.candles;
  const capabilities: ProviderCapabilityDescriptor = Object.freeze({
    adapterImplementation: { quotes: true, candles: true, streaming: false },
    credentialsConfigured: typeof configuration.token === "string" && configuration.token.trim().length > 0,
    authenticationEvidence: "not_probed",
    exchangeCoverage: {
      nse: nse.quote || nse.candles ? "unverified" : "unsupported",
      bse: bse.quote || bse.candles ? "unverified" : "unsupported",
    },
    mappingConfidence: configuration.mappings.length > 0 ? "explicit_but_unverified" : "unavailable",
    timestampSemantics: quoteAvailable || candleAvailable ? "unverified" : "unavailable",
    timestampFreshness: quoteAvailable || candleAvailable ? "not_attested" : "unavailable",
    rateLimits: "unknown",
    providerAvailability: typeof configuration.token === "string" && configuration.token.trim()
      ? "configured"
      : "unconfigured",
    entitlement: quoteAvailable || candleAvailable
      ? "operator_attested"
      : configuration.quote || configuration.quoteFallback || configuration.candle
        ? "unverified"
        : "not_configured",
    quotes: quoteAvailable ? "conditionally_available" : "unsupported",
    candles: candleAvailable ? "conditionally_available" : "unsupported",
    streaming: "unsupported",
    nse: nse.quote || nse.candles ? "conditionally_available" : "unsupported",
    bse: bse.quote || bse.candles ? "conditionally_available" : "unsupported",
    instrumentMapping: configuration.mappings.length > 0 ? "explicit_per_instrument" : "unavailable",
    sourceTimestamp: quoteAvailable || candleAvailable ? "provider_timestamp" : "unavailable",
    marketDepth: "unsupported",
  });

  return {
    providerId: FINNHUB_PROVIDER_ID,
    capabilities,
    normalizeQuote(instrument, response, fetchedAt) {
      return normalizeFinnhubQuote(instrument, response, fetchedAt, configuration);
    },
    normalizeCandles(instrument, interval, response, fetchedAt) {
      return normalizeFinnhubCandles(instrument, interval, response, configuration, fetchedAt);
    },
    async fetchQuote(instrument) {
      return fetchQuoteWithConfiguration(instrument, configuration.quote);
    },
    getVerifiedQuoteModes,
    async fetchQuoteForMode(instrument, dataMode) {
      const quoteConfiguration = verifiedQuoteConfiguration(instrument, dataMode);
      if (!quoteConfiguration) {
        const availability = getVerifiedQuoteModes(instrument);
        if (!availability.success) return availability;
        return { success: false, error: "entitlement_unverified" };
      }
      return fetchQuoteWithConfiguration(instrument, quoteConfiguration);
    },
    async fetchCandles(instrument, interval, range) {
      if (!configuration.candle) {
        return { success: false, error: "missing_candle_configuration" };
      }
      if (!isHistoricalInterval(interval)) {
        return { success: false, error: "unsupported_candle_resolution" };
      }
      if (
        !isFinnhubTimestampUnit(configuration.candle.providerTimestampUnit) ||
        configuration.candle.volumeUnit !== "SHARES" ||
        (configuration.candle.dataMode !== "realtime" &&
          configuration.candle.dataMode !== "delayed" &&
          configuration.candle.dataMode !== "end_of_day")
      ) return { success: false, error: "provider_configuration_invalid" };
      if (!isRecord(configuration.candle.resolutionMap)) {
        return { success: false, error: "provider_configuration_invalid" };
      }
      const resolution = configuration.candle.resolutionMap[interval];
      if (typeof resolution !== "string" || resolution.trim().length === 0) {
        return { success: false, error: "unsupported_candle_resolution" };
      }
      if (!isValidHistoricalRange(range)) {
        return { success: false, error: "invalid_candle_range" };
      }
      const maxRangeSeconds = configuration.candle.maxRangeSeconds;
      if (
        maxRangeSeconds !== undefined &&
        (!Number.isSafeInteger(maxRangeSeconds) || maxRangeSeconds <= 0)
      ) return { success: false, error: "provider_configuration_invalid" };
      if (maxRangeSeconds !== undefined && range.to - range.from > maxRangeSeconds) {
        return { success: false, error: "candle_range_too_large" };
      }
      const mapping = resolveInstrument(instrument);
      if (!mapping.success) {
        if (mapping.error === "unsupported_instrument") {
          return { success: false, error: "unsupported_instrument" };
        }
        if (
          mapping.error === "duplicate_mapping" ||
          mapping.error === "mapping_configuration_conflict" ||
          mapping.error === "provider_instrument_id_conflict"
        ) return { success: false, error: mapping.error };
        return { success: false, error: "malformed_mapping_configuration" };
      }
      if (
        !entitlementSupports(
          configuration.candle.entitlement,
          instrument.exchange,
          "historical",
          configuration.candle.dataMode,
          configuration.candle.verifiedAccountPlan,
        )
      ) return { success: false, error: "entitlement_unverified" };
      if (!verifiedHistoricalIntervals(configuration.candle.entitlement)?.includes(interval)) {
        return { success: false, error: "unsupported_candle_resolution" };
      }
      const requestResult = await request("/stock/candle", {
        symbol: mapping.providerInstrumentId,
        resolution,
        from: String(range.from),
        to: String(range.to),
      });
      if (!requestResult.success) return requestResult;
      return normalizeFinnhubCandles(
        instrument,
        interval,
        requestResult.payload,
        configuration,
        new Date(),
      );
    },
  };
}

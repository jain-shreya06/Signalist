import assert from "node:assert/strict";
import test from "node:test";
import {
  decimalInrToPaise,
  normalizeSymbol,
  resolveProviderInstrument,
  validateExchange,
  validateHistoricalCandle,
  validateInstrumentIdentity,
  validateCanonicalVolume,
  validatePaiseValue,
  validateProviderInstrumentMapping,
  validateQuote,
  validateRawQuote,
  validateRawHistoricalCandle,
  validateTimestamp,
  validateVolume,
} from "../server/src/domain/market-data/index.ts";

test("NSE and BSE exchanges are accepted and invalid exchanges are rejected", () => {
  assert.deepEqual(validateExchange("nse"), { success: true, exchange: "NSE" });
  assert.deepEqual(validateExchange(" BSE "), { success: true, exchange: "BSE" });
  for (const value of ["NYSE", "NASDAQ", "", " ", "btc", null, undefined, 123]) {
    assert.deepEqual(validateExchange(value), { success: false, error: "invalid_exchange" });
  }
});

test("symbols normalize to uppercase and reject malformed symbols", () => {
  assert.deepEqual(normalizeSymbol(" reliance "), { success: true, symbol: "RELIANCE" });
  assert.deepEqual(normalizeSymbol("brk.b"), { success: true, symbol: "BRK.B" });
  for (const value of ["", " ", "../AAPL", "RELIANCE/USER", "A".repeat(31), "BTC-USD/", null, undefined]) {
    assert.deepEqual(normalizeSymbol(value), { success: false, error: "invalid_symbol" });
  }
});

test("canonical instrument identity requires an NSE or BSE exchange and valid symbol", () => {
  assert.deepEqual(
    validateInstrumentIdentity({ exchange: "nse", symbol: " reliance " }),
    { success: true, instrument: { exchange: "NSE", symbol: "RELIANCE" } },
  );
  assert.deepEqual(validateInstrumentIdentity({ exchange: "NYSE", symbol: "AAPL" }), {
    success: false,
    error: "invalid_instrument_identity",
  });
  assert.equal(validateInstrumentIdentity({ exchange: "NSE", symbol: "BAD/NAME" }).success, false);
  assert.equal(validateInstrumentIdentity(null).success, false);
});

test("strict INR decimal conversion returns exact paise", () => {
  const cases: Array<[unknown, number]> = [
    ["123", 12_300],
    ["123.4", 12_340],
    ["123.40", 12_340],
    ["123.4000", 12_340],
    ["0.01", 1],
    ["0", 0],
  ];
  for (const [input, paise] of cases) {
    assert.deepEqual(decimalInrToPaise(input), { success: true, paise });
  }
});

test("decimal conversion rejects sub-paise precision and malformed values", () => {
  for (const value of ["12.341", "12.3401", "12.3001", "-1", "-1.00", "", " ", "1.", "1e3", "NaN", null, undefined, 123.4, 0, Number.NaN]) {
    assert.equal(decimalInrToPaise(value).success, false, String(value));
  }
  assert.deepEqual(decimalInrToPaise("12.34100"), { success: false, error: "nonzero_sub_paise" });
  assert.deepEqual(decimalInrToPaise("12.3400"), { success: true, paise: 1234 });
  assert.deepEqual(decimalInrToPaise("0"), { success: true, paise: 0 });
  assert.deepEqual(decimalInrToPaise("0.00"), { success: true, paise: 0 });
  assert.deepEqual(decimalInrToPaise(Number.NaN), { success: false, error: "invalid_decimal" });
  assert.deepEqual(decimalInrToPaise(Number.POSITIVE_INFINITY), { success: false, error: "invalid_decimal" });
});

test("decimal conversion handles safe-integer boundaries", () => {
  assert.deepEqual(
    decimalInrToPaise(String(Number.MAX_SAFE_INTEGER)),
    { success: false, error: "paise_overflow" },
  );
  assert.deepEqual(
    decimalInrToPaise("90071992547409.91"),
    { success: true, paise: Number.MAX_SAFE_INTEGER },
  );
  assert.deepEqual(validatePaiseValue(Number.MAX_SAFE_INTEGER), {
    success: true,
    paise: Number.MAX_SAFE_INTEGER,
  });
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1", null, undefined]) {
    assert.deepEqual(validatePaiseValue(value), { success: false, error: "invalid_paise" });
  }
});

test("timestamps accept valid dates and reject malformed values", () => {
  assert.equal(validateTimestamp("2026-01-02T03:04:05Z").success, true);
  assert.equal(validateTimestamp(new Date("2026-01-02T03:04:05.000Z")).success, true);
  for (const value of ["", "not-a-date", "2026-02-30T00:00:00Z", null, undefined, Number.NaN, new Date(Number.NaN)]) {
    assert.deepEqual(validateTimestamp(value), { success: false, error: "invalid_timestamp" });
  }
});

test("volume uses explicit whole-share semantics and rejects invalid values", () => {
  assert.deepEqual(validateVolume(0), { success: true, volume: { value: 0, unit: "SHARES" } });
  assert.deepEqual(validateVolume(123_456), {
    success: true,
    volume: { value: 123_456, unit: "SHARES" },
  });
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "100", null, undefined]) {
    assert.deepEqual(validateVolume(value), { success: false, error: "invalid_volume" });
  }
});

test("canonical volume rejects invalid units with invalid_volume_unit", () => {
  assert.deepEqual(validateCanonicalVolume({ value: 100, unit: "LOT" }), {
    success: false,
    error: "invalid_volume_unit",
  });
});

const VALID_QUOTE = {
  exchange: "NSE",
  symbol: "RELIANCE",
  currency: "INR",
  lastTradedPrice: "2500.25",
  open: "2490.00",
  high: "2510.50",
  low: "2485.10",
  previousClose: "2488.75",
  volume: 123456,
  volumeUnit: "SHARES",
  providerId: "provider-a",
  providerAt: "2026-01-02T03:04:05Z",
  fetchedAt: "2026-01-02T03:04:06Z",
  dataMode: "realtime",
  freshness: "fresh",
};

test("available quotes normalize to paise and preserve data mode and timestamps", () => {
  const result = validateRawQuote(VALID_QUOTE);
  assert.equal(result.success, true);
  if (!result.success) return;
  const expected = {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "provider-a",
    providerAt: new Date("2026-01-02T03:04:05Z"),
    fetchedAt: new Date("2026-01-02T03:04:06Z"),
    dataMode: "realtime",
    freshness: "fresh",
    lastTradedPricePaise: 250_025,
    openPaise: 249_000,
    highPaise: 251_050,
    lowPaise: 248_510,
    previousClosePaise: 248_875,
    volume: { value: 123456, unit: "SHARES" },
  };
  assert.deepEqual(result.quote, expected);
  assert.equal(validateQuote(result.quote).success, true);
  assert.equal(validateQuote({
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    lastTradedPrice: "2500.25",
    open: "2490.00",
    high: "2510.50",
    low: "2485.10",
    previousClose: "2488.75",
    volume: 123456,
    volumeUnit: "SHARES",
    providerId: "provider-a",
    providerAt: new Date("2026-01-02T03:04:05Z"),
    fetchedAt: new Date("2026-01-02T03:04:06Z"),
    dataMode: "realtime",
    freshness: "fresh",
  }).success, false);
});

test("delayed and stale quotes are valid when timestamps and relationships are valid", () => {
  const result = validateRawQuote({
    ...VALID_QUOTE,
    dataMode: "delayed",
    freshness: "stale",
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.quote.dataMode, "delayed");
    assert.equal(result.quote.freshness, "stale");
  }
});

test("unavailable quotes cannot silently become zero or valid market values", () => {
  const result = validateRawQuote({
    exchange: "BSE",
    symbol: "500325",
    currency: "INR",
    providerId: "provider-a",
    providerAt: null,
    fetchedAt: "2026-01-02T03:04:06Z",
    dataMode: "delayed",
    freshness: "unavailable",
    lastTradedPricePaise: null,
    openPaise: null,
    highPaise: null,
    lowPaise: null,
    previousClosePaise: null,
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.quote.freshness, "unavailable");
    assert.equal(result.quote.lastTradedPricePaise, null);
    assert.equal(validateQuote(result.quote).success, true);
  }

  assert.equal(validateRawQuote({
    ...VALID_QUOTE,
    freshness: "unavailable",
    lastTradedPricePaise: 1,
  }).success, false);
  assert.equal(validateRawQuote({
    exchange: "BSE",
    symbol: "500325",
    currency: "INR",
    providerId: "provider-a",
    providerAt: undefined,
    fetchedAt: "2026-01-02T03:04:06Z",
    dataMode: "delayed",
    freshness: "unavailable",
    lastTradedPricePaise: null,
    openPaise: null,
    highPaise: null,
    lowPaise: null,
    previousClosePaise: null,
    volume: null,
  }).success, false);
  assert.equal(validateQuote({
    exchange: "BSE",
    symbol: "500325",
    currency: "INR",
    providerId: "provider-a",
    providerAt: undefined,
    fetchedAt: new Date("2026-01-02T03:04:06Z"),
    dataMode: "delayed",
    freshness: "unavailable",
    lastTradedPricePaise: null,
    openPaise: null,
    highPaise: null,
    lowPaise: null,
    previousClosePaise: null,
    volume: null,
  }).success, false);
});

test("raw unavailable quotes reject contradictory raw market-value fields", () => {
  const base = {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "provider-a",
    providerAt: null,
    fetchedAt: "2026-01-02T03:04:06Z",
    dataMode: "delayed",
    freshness: "unavailable",
  };
  for (const field of [
    "lastTradedPrice",
    "open",
    "high",
    "low",
    "previousClose",
    "volume",
  ]) {
    assert.deepEqual(
      validateRawQuote({ ...base, [field]: null }),
      { success: false, error: "unavailable_quote_has_raw_market_values" },
    );
    assert.deepEqual(
      validateRawQuote({ ...base, [field]: 123 }),
      { success: false, error: "unavailable_quote_has_raw_market_values" },
    );
  }
});

test("canonical unavailable and available quotes enforce timestamp and paise boundaries", () => {
  const baseUnavailable = {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "provider-a",
    providerAt: null,
    fetchedAt: new Date("2026-01-02T03:04:06Z"),
    dataMode: "delayed" as const,
    freshness: "unavailable" as const,
    lastTradedPricePaise: null,
    openPaise: null,
    highPaise: null,
    lowPaise: null,
    previousClosePaise: null,
    volume: null,
  };
  assert.equal(validateQuote(baseUnavailable).success, true);
  assert.equal(validateQuote({
    ...baseUnavailable,
    lastTradedPricePaise: 1,
  }).success, false);
  assert.equal(validateQuote({
    ...baseUnavailable,
    volume: { value: 100, unit: "SHARES" },
  }).success, false);

  const baseAvailable = {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "provider-a",
    providerAt: new Date("2026-01-02T03:04:05Z"),
    fetchedAt: new Date("2026-01-02T03:04:06Z"),
    dataMode: "realtime" as const,
    freshness: "fresh" as const,
    lastTradedPricePaise: 250_025,
    openPaise: 249_000,
    highPaise: 251_050,
    lowPaise: 248_510,
    previousClosePaise: 248_875,
    volume: { value: 123456, unit: "SHARES" },
  };
  assert.equal(validateQuote(baseAvailable).success, true);
  assert.equal(validateQuote({ ...baseAvailable, providerAt: null }).success, false);
  assert.equal(validateQuote({
    ...baseAvailable,
    providerAt: new Date("invalid"),
  }).success, false);
  assert.equal(validateQuote({
    ...baseAvailable,
    lastTradedPricePaise: -1,
  }).success, false);
  assert.equal(validateQuote({
    ...baseAvailable,
    lastTradedPricePaise: Number.MAX_SAFE_INTEGER + 1,
  }).success, false);
});

test("quotes reject malformed timestamps, data modes, prices and relationships", () => {
  for (const overrides of [
    { providerAt: "not-a-date" },
    { fetchedAt: "not-a-date" },
    { providerAt: "2026-01-02T03:04:07Z" },
    { dataMode: "live" },
    { freshness: "unknown" },
    { currency: "USD" },
    { volume: -1 },
    { volumeUnit: "LOT" },
    { lastTradedPrice: "12.341" },
  ]) {
    assert.equal(validateRawQuote({ ...VALID_QUOTE, ...overrides }).success, false);
  }

  assert.equal(validateRawQuote({
    ...VALID_QUOTE,
    high: "2480.00",
  }).success, false);
  assert.equal(validateRawQuote({
    ...VALID_QUOTE,
    low: "2520.00",
  }).success, false);
});

const VALID_CANDLE = {
  exchange: "BSE",
  symbol: "500325",
  currency: "INR",
  timestamp: "2026-01-02T03:45:00Z",
  fetchedAt: "2026-01-02T03:45:01Z",
  interval: "5m",
  open: "2490.00",
  high: "2510.50",
  low: "2485.10",
  close: "2500.25",
  volume: 123456,
  volumeUnit: "SHARES",
  providerId: "provider-a",
  providerInstrumentId: "500325.BO",
  dataMode: "end_of_day",
  freshness: "fresh",
};

test("historical candles validate and normalize OHLCV data", () => {
  const result = validateRawHistoricalCandle(VALID_CANDLE);
  assert.equal(result.success, true);
  if (!result.success) return;
  const expected = {
    exchange: "BSE",
    symbol: "500325",
    currency: "INR",
    timestamp: new Date("2026-01-02T03:45:00Z"),
    fetchedAt: new Date("2026-01-02T03:45:01Z"),
    interval: "5m",
    openPaise: 249_000,
    highPaise: 251_050,
    lowPaise: 248_510,
    closePaise: 250_025,
    volume: { value: 123456, unit: "SHARES" },
    providerId: "provider-a",
    providerInstrumentId: "500325.BO",
    dataMode: "end_of_day",
    freshness: "fresh",
  };
  assert.deepEqual(result.candle, expected);
  assert.equal(validateHistoricalCandle(result.candle).success, true);
  assert.equal(validateHistoricalCandle({
    exchange: "BSE",
    symbol: "500325",
    currency: "INR",
    timestamp: new Date("2026-01-02T03:45:00Z"),
    fetchedAt: new Date("2026-01-02T03:45:01Z"),
    interval: "5m",
    open: "2490.00",
    high: "2510.50",
    low: "2485.10",
    close: "2500.25",
    volume: { value: 123456, unit: "SHARES" },
    providerId: "provider-a",
    providerInstrumentId: "500325.BO",
    dataMode: "end_of_day",
    freshness: "fresh",
  }).success, false);
});

test("historical candles reject invalid intervals, timestamps, volume and OHLC relationships", () => {
  for (const overrides of [
    { interval: "ticks" },
    { timestamp: "invalid" },
    { fetchedAt: "invalid" },
    { fetchedAt: "2026-01-02T03:44:59Z" },
    { providerId: "" },
    { providerInstrumentId: " " },
    { freshness: "unknown" },
    { volume: -1 },
    { volumeUnit: "LOT" },
    { dataMode: "live" },
    { high: "2480.00" },
    { low: "2520.00" },
    { close: "12.341" },
  ]) {
    assert.equal(validateRawHistoricalCandle({ ...VALID_CANDLE, ...overrides }).success, false);
  }
});

test("historical candles require valid retrieval and provider provenance", () => {
  for (const overrides of [
    { fetchedAt: undefined },
    { fetchedAt: "not-a-date" },
    { fetchedAt: "2026-01-02T03:44:59Z" },
    { providerId: undefined },
    { providerId: " " },
    { providerInstrumentId: " " },
    { freshness: undefined },
    { freshness: "unavailable" },
  ]) {
    assert.equal(validateRawHistoricalCandle({ ...VALID_CANDLE, ...overrides }).success, false);
  }
});

test("historical candle normalization does not invent an unavailable provider instrument identity", () => {
  const { providerInstrumentId: _providerInstrumentId, ...withoutProviderInstrumentId } = VALID_CANDLE;
  const result = validateRawHistoricalCandle(withoutProviderInstrumentId);
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(Object.hasOwn(result.candle, "providerInstrumentId"), false);
  }
});

test("provider mappings require explicit canonical and provider identifiers", () => {
  const mapping = {
    providerId: "provider-a",
    exchange: "nse",
    canonicalSymbol: " reliance ",
    providerInstrumentId: "RELIANCE.NS",
  };
  assert.deepEqual(validateProviderInstrumentMapping(mapping), {
    success: true,
    mapping: {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE.NS",
    },
  });
  assert.equal(validateProviderInstrumentMapping({
    providerId: "",
    exchange: "NSE",
    canonicalSymbol: "RELIANCE",
    providerInstrumentId: "RELIANCE.NS",
  }).success, false);
});

test("provider lookup resolves only exact mapped identities and rejects unsupported instruments", () => {
  const mappings = [
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE.NS",
    },
  ];
  assert.deepEqual(resolveProviderInstrument(mappings, "provider-a", "nse", " reliance "), {
    success: true,
    providerInstrumentId: "RELIANCE.NS",
  });
  assert.deepEqual(resolveProviderInstrument(mappings, "provider-a", "BSE", "RELIANCE"), {
    success: false,
    error: "unsupported_instrument",
  });
  assert.deepEqual(resolveProviderInstrument(mappings, "provider-a", "NYSE", "RELIANCE"), {
    success: false,
    error: "unsupported_instrument",
  });
  assert.deepEqual(resolveProviderInstrument([], "provider-a", "NSE", "RELIANCE"), {
    success: false,
    error: "unsupported_instrument",
  });
});

test("provider mapping lookup detects duplicate and conflicting configurations", () => {
  const identical = [
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE.NS",
    },
    {
      providerId: "provider-a",
      exchange: "nse",
      canonicalSymbol: " reliance ",
      providerInstrumentId: "RELIANCE.NS",
    },
  ];
  assert.deepEqual(resolveProviderInstrument(identical, "provider-a", "NSE", "RELIANCE"), {
    success: false,
    error: "duplicate_mapping",
  });

  const conflicting = [
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE.NS",
    },
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE-BSE",
    },
  ];
  assert.deepEqual(resolveProviderInstrument(conflicting, "provider-a", "NSE", "RELIANCE"), {
    success: false,
    error: "mapping_configuration_conflict",
  });
});

test("provider mapping lookup rejects malformed configuration", () => {
  assert.deepEqual(resolveProviderInstrument([
    {
      providerId: "provider-a",
      exchange: "NYSE",
      canonicalSymbol: "AAPL",
      providerInstrumentId: "AAPL",
    },
  ], "provider-a", "NSE", "RELIANCE"), {
    success: false,
    error: "malformed_mapping_configuration",
  });
  assert.deepEqual(resolveProviderInstrument(null as unknown as readonly unknown[], "provider-a", "NSE", "RELIANCE"), {
    success: false,
    error: "malformed_mapping_configuration",
  });
});

test("provider mapping lookup rejects reused provider identifiers", () => {
  assert.deepEqual(resolveProviderInstrument([
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "ABC",
      providerInstrumentId: "SHARED-ID",
    },
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "XYZ",
      providerInstrumentId: "SHARED-ID",
    },
  ], "provider-a", "NSE", "ABC"), {
    success: false,
    error: "provider_instrument_id_conflict",
  });

  assert.deepEqual(resolveProviderInstrument([
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "ABC",
      providerInstrumentId: "SHARED-ID",
    },
    {
      providerId: "provider-a",
      exchange: "BSE",
      canonicalSymbol: "XYZ",
      providerInstrumentId: "SHARED-ID",
    },
  ], "provider-a", "NSE", "ABC"), {
    success: false,
    error: "provider_instrument_id_conflict",
  });
});

test("normal distinct provider identifiers resolve successfully", () => {
  assert.deepEqual(resolveProviderInstrument([
    {
      providerId: "provider-a",
      exchange: "NSE",
      canonicalSymbol: "ABC",
      providerInstrumentId: "ABC.NS",
    },
    {
      providerId: "provider-a",
      exchange: "BSE",
      canonicalSymbol: "XYZ",
      providerInstrumentId: "XYZ.BO",
    },
  ], "provider-a", "BSE", "xyz"), {
    success: true,
    providerInstrumentId: "XYZ.BO",
  });
});

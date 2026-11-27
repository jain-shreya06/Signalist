import assert from "node:assert/strict";
import test from "node:test";
import {
  createMarketDataService,
  MarketDataServiceError,
  type MarketDataProvider,
  type MarketDataProviderErrorCode,
  type MarketDataProviderResult,
} from "../server/src/services/market-data.service.ts";
import type {
  HistoricalCandle,
  HistoricalInterval,
  InstrumentIdentity,
  NormalizedQuote,
} from "../server/src/domain/market-data/market-data.types.ts";
import {
  createFinnhubAdapter,
  normalizeFinnhubCandles,
} from "../server/src/providers/finnhub/finnhub.adapter.ts";
import type { FinnhubAdapterConfiguration } from "../server/src/providers/finnhub/finnhub.types.ts";

const INSTRUMENT: InstrumentIdentity = { exchange: "NSE", symbol: "RELIANCE" };

function candle(timestamp: number, overrides: Partial<HistoricalCandle> = {}): HistoricalCandle {
  return {
    ...INSTRUMENT,
    currency: "INR",
    timestamp: new Date(timestamp * 1_000),
    fetchedAt: new Date((timestamp + 1) * 1_000),
    interval: "1d",
    openPaise: 249_000,
    highPaise: 251_050,
    lowPaise: 248_510,
    closePaise: 250_025,
    volume: { value: 123_456, unit: "SHARES" },
    providerId: "mock",
    providerInstrumentId: "MOCK.RELIANCE",
    dataMode: "end_of_day",
    freshness: "fresh",
    ...overrides,
  };
}

const DEFAULT_CANDLE = candle(2);

function providerWithCandles(
  fetch: MarketDataProvider["fetchCandles"],
  providerId: string | null = "mock",
): MarketDataProvider {
  return {
    ...(providerId === null ? {} : { providerId }),
    async fetchQuote(): Promise<MarketDataProviderResult<NormalizedQuote>> {
      throw new Error("quote path must not be used by historical retrieval");
    },
    fetchCandles: fetch,
  };
}

test("historical service delegates validated input and returns inclusive-range candles chronologically", async () => {
  let received: {
    instrument: InstrumentIdentity;
    interval: HistoricalInterval;
    range: Readonly<{ from: number; to: number }>;
  } | undefined;
  const service = createMarketDataService(providerWithCandles(async (instrument, interval, range) => {
    received = { instrument, interval, range };
    return { success: true, value: [candle(3), candle(1)] };
  }), { clock: () => new Date(5_000) });

  const result = await service.fetchCandles(
    { exchange: " nse ", symbol: " reliance " },
    "1d",
    { from: 1, to: 3 },
  );

  assert.deepEqual(received, {
    instrument: INSTRUMENT,
    interval: "1d",
    range: { from: 1, to: 3 },
  });
  assert.deepEqual(result.map((item) => item.timestamp.getTime()), [1_000, 3_000]);
  assert.deepEqual(result.map((item) => item.fetchedAt.getTime()), [2_000, 4_000]);
  assert.deepEqual(result.map((item) => item.freshness), ["fresh", "fresh"]);
  assert.deepEqual(result.map((item) => item.providerInstrumentId), ["MOCK.RELIANCE", "MOCK.RELIANCE"]);
  assert.notEqual(result[0].timestamp.getTime(), result[0].fetchedAt.getTime());
});

test("historical service rejects future event and retrieval timestamps independently of requested range", async () => {
  const futureEventService = createMarketDataService(providerWithCandles(async () => ({
    success: true,
    value: [candle(6)],
  })), { clock: () => new Date(5_000) });
  await assert.rejects(
    futureEventService.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 10 }),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "MALFORMED_PROVIDER_RESPONSE",
  );

  const futureRetrievalService = createMarketDataService(providerWithCandles(async () => ({
    success: true,
    value: [candle(2, { fetchedAt: new Date(6_000) })],
  })), { clock: () => new Date(5_000) });
  await assert.rejects(
    futureRetrievalService.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 10 }),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "MALFORMED_PROVIDER_RESPONSE",
  );

  const futureRangeService = createMarketDataService(providerWithCandles(async () => ({
    success: true,
    value: [candle(100, { fetchedAt: new Date(101_000) })],
  })), { clock: () => new Date(5_000) });
  await assert.rejects(
    futureRangeService.fetchCandles(INSTRUMENT, "1d", { from: 99, to: 102 }),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "MALFORMED_PROVIDER_RESPONSE",
  );
});

test("historical service rejects candles without required provenance", async (context) => {
  for (const [description, overrides] of [
    ["missing retrieval time", { fetchedAt: undefined }],
    ["missing provider identity", { providerId: "" }],
    ["invalid freshness", { freshness: "unverified" }],
  ] as const) {
    await context.test(description, async () => {
      const service = createMarketDataService(providerWithCandles(async () => ({
        success: true,
        value: [candle(2, overrides as Partial<HistoricalCandle>)],
      })), { clock: () => new Date(5_000) });
      await assert.rejects(
        service.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3 }),
        (error: unknown) => error instanceof MarketDataServiceError && error.code === "MALFORMED_PROVIDER_RESPONSE",
      );
    });
  }
});

test("historical service rejects malformed and non-increasing ranges before provider invocation", async () => {
  let calls = 0;
  const service = createMarketDataService(providerWithCandles(async () => {
    calls += 1;
    return { success: true, value: [DEFAULT_CANDLE] };
  }));

  for (const range of [
    { from: 1, to: 1 },
    { from: 2, to: 1 },
    { from: -1, to: 1 },
    { from: 1.5, to: 2 },
    { from: Number.MAX_SAFE_INTEGER + 1, to: Number.MAX_SAFE_INTEGER + 2 },
    { from: 8_640_000_000_001, to: 8_640_000_000_002 },
    null,
    { from: 1, to: "2" },
  ]) {
    await assert.rejects(
      service.fetchCandles(INSTRUMENT, "1d", range as never),
      (error: unknown) => error instanceof MarketDataServiceError && error.code === "INVALID_CANDLE_RANGE",
    );
  }
  assert.equal(calls, 0);
});

test("historical service rejects invalid instruments and intervals before provider invocation", async () => {
  let calls = 0;
  const service = createMarketDataService(providerWithCandles(async () => {
    calls += 1;
    return { success: true, value: [DEFAULT_CANDLE] };
  }));

  await assert.rejects(
    service.fetchCandles({ exchange: "LSE", symbol: "RELIANCE" }, "1d", { from: 1, to: 2 }),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "INVALID_INSTRUMENT",
  );
  await assert.rejects(
    service.fetchCandles(INSTRUMENT, "ticks", { from: 1, to: 2 }),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "INVALID_CANDLE_INTERVAL",
  );
  assert.equal(calls, 0);
});

test("historical service rejects empty, duplicate, out-of-range, mixed, and malformed series", async (context) => {
  const invalidSeries: Array<readonly [string, readonly HistoricalCandle[], string, (string | null)?]> = [
    ["empty series", [], "CANDLE_UNAVAILABLE"],
    ["duplicate timestamps", [candle(1), candle(1)], "MALFORMED_PROVIDER_RESPONSE"],
    ["timestamp before range", [candle(0)], "MALFORMED_PROVIDER_RESPONSE"],
    ["wrong symbol", [candle(2, { symbol: "TCS" })], "MALFORMED_PROVIDER_RESPONSE"],
    ["wrong exchange", [candle(2, { exchange: "BSE" })], "MALFORMED_PROVIDER_RESPONSE"],
    ["wrong interval", [candle(2, { interval: "5m" })], "MALFORMED_PROVIDER_RESPONSE"],
    ["mixed providers", [candle(1), candle(2, { providerId: "another-provider" })], "MALFORMED_PROVIDER_RESPONSE", null],
    ["mixed provider instruments", [candle(1), candle(2, { providerInstrumentId: "OTHER.RELIANCE" })], "MALFORMED_PROVIDER_RESPONSE"],
    ["unconfigured provider", [candle(2, { providerId: "another-provider" })], "MALFORMED_PROVIDER_RESPONSE"],
    ["invalid price", [candle(2, { openPaise: 0 })], "MALFORMED_PROVIDER_RESPONSE"],
    ["invalid timestamp", [candle(2, { timestamp: new Date(Number.NaN) })], "MALFORMED_PROVIDER_RESPONSE"],
    ["negative volume", [candle(2, { volume: { value: -1, unit: "SHARES" } })], "MALFORMED_PROVIDER_RESPONSE"],
    ["missing volume", [candle(2, { volume: undefined as never })], "MALFORMED_PROVIDER_RESPONSE"],
    ["wrong volume unit", [candle(2, { volume: { value: 1, unit: "LOTS" as never } })], "MALFORMED_PROVIDER_RESPONSE"],
    ["timestamp after range", [candle(4)], "MALFORMED_PROVIDER_RESPONSE"],
  ];

  for (const [description, series, expectedError, providerId] of invalidSeries) {
    await context.test(description, async () => {
      const service = createMarketDataService(providerWithCandles(
        async () => ({ success: true, value: series }),
        providerId,
      ));
      await assert.rejects(
        service.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3 }),
        (error: unknown) => error instanceof MarketDataServiceError &&
          error.code === expectedError,
      );
    });
  }
});

test("historical service maps provider failures and rejects partial series without exposing provider details", async () => {
  const errorMappings: ReadonlyArray<readonly [MarketDataProviderErrorCode, string]> = [
    ["entitlement_unverified", "ENTITLEMENT_UNVERIFIED"],
    ["provider_configuration_invalid", "PROVIDER_CONFIGURATION_INVALID"],
    ["mapping_not_found", "PROVIDER_MAPPING_NOT_FOUND"],
    ["unsupported_candle_resolution", "UNSUPPORTED_CANDLE_RESOLUTION"],
    ["provider_timeout", "PROVIDER_TIMEOUT"],
    ["provider_authentication_error", "PROVIDER_AUTHENTICATION_FAILED"],
    ["provider_rate_limited", "PROVIDER_RATE_LIMITED"],
    ["provider_http_error", "PROVIDER_UNAVAILABLE"],
    ["malformed_provider_response", "MALFORMED_PROVIDER_RESPONSE"],
    ["candle_unavailable", "CANDLE_UNAVAILABLE"],
    ["invalid_candle_range", "INVALID_CANDLE_RANGE"],
    ["candle_range_too_large", "CANDLE_RANGE_TOO_LARGE"],
  ];

  for (const [providerError, expectedCode] of errorMappings) {
    const service = createMarketDataService(providerWithCandles(async () => ({ success: false, error: providerError })));
    await assert.rejects(
      service.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3 }),
      (error: unknown) => error instanceof MarketDataServiceError &&
        error.code === expectedCode && !error.message.includes(providerError),
    );
  }

  const thrownService = createMarketDataService(providerWithCandles(async () => {
    throw new Error("token=private raw payload");
  }));
  await assert.rejects(
    thrownService.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3 }),
    (error: unknown) => error instanceof MarketDataServiceError &&
      error.code === "PROVIDER_UNAVAILABLE" && !error.message.includes("private"),
  );

  const malformedService = createMarketDataService(providerWithCandles(async () => ({
    success: true,
    value: [DEFAULT_CANDLE, candle(2, { closePaise: -1 })],
  })));
  await assert.rejects(
    malformedService.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3 }),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "MALFORMED_PROVIDER_RESPONSE",
  );

  const unknownErrorService = createMarketDataService(providerWithCandles(async () => ({
    success: false,
    error: "private_provider_error" as never,
  })));
  await assert.rejects(
    unknownErrorService.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3 }),
    (error: unknown) => error instanceof MarketDataServiceError &&
      error.code === "PROVIDER_UNAVAILABLE" && !error.message.includes("private"),
  );
});

function finnhubConfiguration(overrides: Record<string, unknown> = {}): FinnhubAdapterConfiguration {
  const entitlement = {
    status: "verified",
    sourceUrl: "https://docs.finnhub.io/docs/api/stock-candles",
    verifiedAt: "2026-01-01T00:00:00Z",
    verifiedBy: "test-fixture-only",
    accountPlan: "fixture-plan",
    exchange: "NSE",
    capability: "historical",
    dataMode: "end_of_day",
    supportedIntervals: ["1d", "5m"],
  };
  return {
    baseUrl: "https://finnhub.io/api/v1",
    token: "mock-token",
    mappings: [{
      providerId: "finnhub",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE.NS",
    }],
    candle: {
      providerTimestampUnit: "unix_seconds",
      dataMode: "end_of_day",
      volumeUnit: "SHARES",
      resolutionMap: { "1d": "D", "5m": "5" },
      entitlement,
      verifiedAccountPlan: "fixture-plan",
      maxRangeSeconds: 3_600,
    },
    ...overrides,
  } as unknown as FinnhubAdapterConfiguration;
}

test("Finnhub historical entitlement is exchange, plan, mode, capability, and interval-specific", async (context) => {
  const baseCandle = finnhubConfiguration().candle;
  const invalidConfigurations: Array<readonly [string, FinnhubAdapterConfiguration, string]> = [
    ["quote-only evidence", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: {
        status: "verified", sourceUrl: "https://docs.finnhub.io/docs/api/quote",
        verifiedAt: "2026-01-01T00:00:00Z", verifiedBy: "test-fixture-only",
        accountPlan: "fixture-plan", exchange: "NSE", capability: "quote", dataMode: "delayed",
      } },
    }), "entitlement_unverified"],
    ["wrong exchange", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { ...baseCandle?.entitlement, exchange: "BSE" } },
    }), "entitlement_unverified"],
    ["wrong account plan", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { ...baseCandle?.entitlement, accountPlan: "different-plan" } },
    }), "entitlement_unverified"],
    ["wrong data mode", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { ...baseCandle?.entitlement, dataMode: "realtime" } },
    }), "entitlement_unverified"],
    ["unattested interval", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { ...baseCandle?.entitlement, supportedIntervals: ["5m"] } },
    }), "unsupported_candle_resolution"],
    ["missing provider resolution", finnhubConfiguration({
      candle: { ...baseCandle, resolutionMap: { "5m": "5" } },
    }), "unsupported_candle_resolution"],
    ["invalid interval evidence", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { ...baseCandle?.entitlement, supportedIntervals: ["1d", "invalid"] } },
    }), "entitlement_unverified"],
    ["missing entitlement despite token", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { status: "unverified", reason: "finnhub_nse_bse_entitlement_not_verified" } },
    }), "entitlement_unverified"],
    ["missing interval evidence", finnhubConfiguration({
      candle: { ...baseCandle, entitlement: { ...baseCandle?.entitlement, supportedIntervals: undefined } },
    }), "entitlement_unverified"],
    ["missing expected plan", finnhubConfiguration({
      candle: { ...baseCandle, verifiedAccountPlan: undefined },
    }), "entitlement_unverified"],
  ];

  for (const [description, configuration, expectedError] of invalidConfigurations) {
    await context.test(description, async () => {
      let calls = 0;
      const adapter = createFinnhubAdapter(configuration, async () => {
        calls += 1;
        return new Response("{\"s\":\"no_data\"}", { status: 200 });
      });
      assert.deepEqual(
        await adapter.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 2 }),
        { success: false, error: expectedError },
      );
      assert.equal(calls, 0);
    });
  }
});

test("Finnhub rejects unsupported and oversized historical ranges before HTTP", async () => {
  let calls = 0;
  const adapter = createFinnhubAdapter(finnhubConfiguration(), async () => {
    calls += 1;
    return new Response("{\"s\":\"no_data\"}", { status: 200 });
  });

  assert.deepEqual(
    await adapter.fetchCandles(INSTRUMENT, "1w", { from: 1, to: 2 }),
    { success: false, error: "unsupported_candle_resolution" },
  );
  assert.deepEqual(
    await adapter.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3_602 }),
    { success: false, error: "candle_range_too_large" },
  );
  assert.deepEqual(
    await adapter.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 1 }),
    { success: false, error: "invalid_candle_range" },
  );
  assert.deepEqual(
    await adapter.fetchCandles({ exchange: "BSE", symbol: "500325" }, "1d", { from: 1, to: 2 }),
    { success: false, error: "unsupported_instrument" },
  );
  assert.equal(calls, 0);

  const invalidLimitAdapter = createFinnhubAdapter(finnhubConfiguration({
    candle: { ...finnhubConfiguration().candle, maxRangeSeconds: 0 },
  }), async () => {
    calls += 1;
    return new Response("{\"s\":\"no_data\"}", { status: 200 });
  });
  assert.deepEqual(
    await invalidLimitAdapter.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 2 }),
    { success: false, error: "provider_configuration_invalid" },
  );
  assert.equal(calls, 0);

  let boundaryCalls = 0;
  const boundaryAdapter = createFinnhubAdapter(finnhubConfiguration(), async () => {
    boundaryCalls += 1;
    return new Response("{\"s\":\"no_data\"}", { status: 200 });
  });
  assert.deepEqual(
    await boundaryAdapter.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 3_601 }),
    { success: false, error: "candle_unavailable" },
  );
  assert.equal(boundaryCalls, 1);
});

test("Finnhub candle normalizer rejects malformed OHLCV, precision, timestamp, and unit values", () => {
  const validPayload = {
    s: "ok",
    c: ["2500.25"],
    o: ["2490"],
    h: ["2510.50"],
    l: ["2485.10"],
    t: ["1760000000"],
    v: ["123456"],
  };
  assert.equal(
    normalizeFinnhubCandles(INSTRUMENT, "1d", validPayload, finnhubConfiguration()).success,
    true,
  );

  const invalidPayloads: Array<readonly [string, Record<string, unknown>]> = [
    ["sub-paise price", { ...validPayload, c: ["2500.001"] }],
    ["malformed price", { ...validPayload, o: ["not-a-price"] }],
    ["negative volume", { ...validPayload, v: ["-1"] }],
    ["fractional volume", { ...validPayload, v: ["1.5"] }],
    ["missing volume", { ...validPayload, v: undefined }],
    ["missing timestamp", { ...validPayload, t: undefined }],
    ["invalid timestamp", { ...validPayload, t: ["invalid"] }],
    ["invalid OHLC relationship", { ...validPayload, h: ["2480"] }],
  ];
  for (const [description, payload] of invalidPayloads) {
    assert.deepEqual(
      normalizeFinnhubCandles(INSTRUMENT, "1d", payload, finnhubConfiguration()),
      { success: false, error: "malformed_provider_response" },
      description,
    );
  }

  const invalidUnitConfiguration = finnhubConfiguration({
    candle: { ...finnhubConfiguration().candle, volumeUnit: "LOTS" },
  });
  assert.deepEqual(
    normalizeFinnhubCandles(INSTRUMENT, "1d", validPayload, invalidUnitConfiguration),
    { success: false, error: "provider_configuration_invalid" },
  );
});

test("Finnhub historical requests preserve provider reliability errors without exposing response details", async () => {
  const cases: ReadonlyArray<readonly [number, string]> = [
    [401, "provider_authentication_error"],
    [403, "provider_authentication_error"],
    [429, "provider_rate_limited"],
    [503, "provider_http_error"],
  ];
  for (const [status, error] of cases) {
    let calls = 0;
    const adapter = createFinnhubAdapter(finnhubConfiguration(), async (input) => {
      calls += 1;
      assert.match(String(input), /stock\/candle/);
      return new Response("sensitive provider response", { status });
    });
    assert.deepEqual(
      await adapter.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 2 }),
      { success: false, error },
    );
    assert.equal(calls, 1);
  }

  const malformedJson = createFinnhubAdapter(finnhubConfiguration(), async () =>
    new Response("{malformed", { status: 200 }));
  assert.deepEqual(
    await malformedJson.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 2 }),
    { success: false, error: "malformed_provider_response" },
  );

  const timeout = createFinnhubAdapter(finnhubConfiguration(), async () => {
    const error = new Error("private provider timeout detail");
    error.name = "TimeoutError";
    throw error;
  });
  assert.deepEqual(
    await timeout.fetchCandles(INSTRUMENT, "1d", { from: 1, to: 2 }),
    { success: false, error: "provider_timeout" },
  );
});
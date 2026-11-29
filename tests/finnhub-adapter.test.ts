import assert from "node:assert/strict";
import test from "node:test";
import {
  createFinnhubAdapter,
  normalizeFinnhubCandles,
  normalizeFinnhubQuote,
} from "../server/src/providers/finnhub/finnhub.adapter.ts";
import type {
  FinnhubAdapterConfiguration,
  FinnhubEntitlement,
} from "../server/src/providers/finnhub/finnhub.types.ts";

function createConfiguration(
  overrides: Partial<FinnhubAdapterConfiguration> = {},
): FinnhubAdapterConfiguration {
  return {
    baseUrl: "https://finnhub.io/api/v1",
    token: "mock-token",
    mappings: [
      {
        providerId: "finnhub",
        exchange: "NSE",
        canonicalSymbol: "RELIANCE",
        providerInstrumentId: "RELIANCE.NS",
      },
      {
        providerId: "finnhub",
        exchange: "BSE",
        canonicalSymbol: "500325",
        providerInstrumentId: "500325.BO",
      },
    ],
    quote: {
      providerTimestampUnit: "unix_seconds",
      dataMode: "delayed",
      freshness: "stale",
      volumeUnit: "SHARES",
      entitlement: {
        status: "verified",
        sourceUrl: "https://docs.finnhub.io/docs/api/quote",
        verifiedAt: "2026-01-01T00:00:00Z",
        verifiedBy: "fixture-verifier",
        accountPlan: "fixture-plan",
        exchange: "NSE",
        capability: "quote",
        dataMode: "delayed",
      },
    },
    candle: {
      providerTimestampUnit: "unix_seconds",
      dataMode: "end_of_day",
      volumeUnit: "SHARES",
      resolutionMap: {
        "1d": "D",
        "5m": "5",
      },
      verifiedAccountPlan: "fixture-plan",
      entitlement: {
        status: "verified",
        sourceUrl: "https://docs.finnhub.io/docs/api/stock-candles",
        verifiedAt: "2026-01-01T00:00:00Z",
        verifiedBy: "fixture-verifier",
        accountPlan: "fixture-plan",
        exchange: "NSE",
        capability: "historical",
        dataMode: "end_of_day",
        supportedIntervals: ["1d", "5m"],
      },
    },
    ...overrides,
  };
}

test("Finnhub capability descriptor reflects mapped exchange and verified configuration scope", () => {
  const adapter = createFinnhubAdapter(createConfiguration(), async () => new Response());

  assert.deepEqual(adapter.capabilities, {
    providerAvailability: "configured",
    entitlement: "operator_attested",
    quotes: "conditionally_available",
    candles: "conditionally_available",
    streaming: "unsupported",
    nse: "conditionally_available",
    bse: "unsupported",
    instrumentMapping: "explicit_per_instrument",
    sourceTimestamp: "provider_timestamp",
    marketDepth: "unsupported",
  });
});

test("Finnhub quote response normalizes with explicit timestamp, mode, volume and mapping", () => {
  const result = normalizeFinnhubQuote(
    { exchange: "NSE", symbol: "RELIANCE" },
    {
      c: "2500.25",
      o: "2490.00",
      h: "2510.50",
      l: "2485.10",
      pc: "2488.75",
      t: "1760000000",
      v: "123456",
    },
    new Date("2026-01-02T03:04:06Z"),
    createConfiguration(),
  );
  assert.equal(result.success, true);
  if (!result.success) return;
  assert.equal(result.value.exchange, "NSE");
  assert.equal(result.value.symbol, "RELIANCE");
  assert.equal(result.value.currency, "INR");
  assert.equal(result.value.lastTradedPricePaise, 250_025);
  assert.equal(result.value.openPaise, 249_000);
  assert.equal(result.value.highPaise, 251_050);
  assert.equal(result.value.lowPaise, 248_510);
  assert.equal(result.value.previousClosePaise, 248_875);
  assert.equal(result.value.dataMode, "delayed");
  assert.equal(result.value.freshness, "stale");
  assert.equal(result.value.providerId, "finnhub");
  assert.equal(result.value.volume.unit, "SHARES");
  assert.equal(result.value.volume.value, 123456);
});

test("Finnhub quote missing required fields returns an unavailable canonical quote", () => {
  const result = normalizeFinnhubQuote(
    { exchange: "NSE", symbol: "RELIANCE" },
    { c: "2500.25", t: "1760000000" },
    new Date("2026-01-02T03:04:06Z"),
    createConfiguration(),
  );
  assert.equal(result.success, true);
  if (!result.success) return;
  assert.equal(result.value.freshness, "unavailable");
  assert.equal(result.value.providerAt, null);
  assert.equal(result.value.lastTradedPricePaise, null);
  assert.equal(result.value.volume, null);
});

test("Finnhub quote rejects missing configuration and unmapped instruments", () => {
  assert.deepEqual(
    normalizeFinnhubQuote(
      { exchange: "NSE", symbol: "RELIANCE" },
      {},
      new Date("2026-01-02T03:04:06Z"),
      createConfiguration({ quote: undefined }),
    ),
    { success: false, error: "missing_quote_configuration" },
  );
  assert.deepEqual(
    normalizeFinnhubQuote(
      { exchange: "BSE", symbol: "UNKNOWN" },
      {},
      new Date("2026-01-02T03:04:06Z"),
      createConfiguration(),
    ),
    { success: false, error: "unsupported_instrument" },
  );
});

test("Finnhub quote rejects malformed responses and invalid numeric values", () => {
  assert.deepEqual(
    normalizeFinnhubQuote(
      { exchange: "NSE", symbol: "RELIANCE" },
      [],
      new Date("2026-01-02T03:04:06Z"),
      createConfiguration(),
    ),
    { success: false, error: "malformed_provider_response" },
  );

  const invalidNumbers = normalizeFinnhubQuote(
    { exchange: "NSE", symbol: "RELIANCE" },
    {
      c: "-1",
      o: "2490",
      h: "2510",
      l: "2485",
      pc: "2488",
      t: "1760000000",
      v: "123",
    },
    new Date("2026-01-02T03:04:06Z"),
    createConfiguration(),
  );
  assert.equal(invalidNumbers.success, false);
  if (!invalidNumbers.success) {
    assert.equal(invalidNumbers.error, "quote_unavailable");
  }

  const invalidTimestamp = normalizeFinnhubQuote(
    { exchange: "NSE", symbol: "RELIANCE" },
    {
      c: "2500",
      o: "2490",
      h: "2510",
      l: "2485",
      pc: "2488",
      t: "not-a-timestamp",
      v: "123",
    },
    new Date("2026-01-02T03:04:06Z"),
    createConfiguration(),
  );
  assert.equal(invalidTimestamp.success, true);
  if (invalidTimestamp.success) {
    assert.equal(invalidTimestamp.value.freshness, "unavailable");
  }
});

test("Finnhub candle response normalizes with explicit configuration", () => {
  const result = normalizeFinnhubCandles(
    { exchange: "NSE", symbol: "RELIANCE" },
    "1d",
    {
      s: "ok",
      c: ["2500.25"],
      o: ["2490.00"],
      h: ["2510.50"],
      l: ["2485.10"],
      t: ["1760000000"],
      v: ["123456"],
    },
    createConfiguration(),
    new Date(1_760_000_001_000),
  );
  assert.equal(result.success, true);
  if (!result.success) return;
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].exchange, "NSE");
  assert.equal(result.value[0].symbol, "RELIANCE");
  assert.equal(result.value[0].currency, "INR");
  assert.equal(result.value[0].openPaise, 249_000);
  assert.equal(result.value[0].highPaise, 251_050);
  assert.equal(result.value[0].lowPaise, 248_510);
  assert.equal(result.value[0].closePaise, 250_025);
  assert.equal(result.value[0].volume.unit, "SHARES");
  assert.equal(result.value[0].volume.value, 123456);
  assert.equal(result.value[0].dataMode, "end_of_day");
  assert.equal(result.value[0].providerId, "finnhub");
  assert.equal(result.value[0].providerInstrumentId, "RELIANCE.NS");
  assert.equal(result.value[0].timestamp.toISOString(), "2025-10-09T08:53:20.000Z");
  assert.equal(result.value[0].fetchedAt.toISOString(), "2025-10-09T08:53:21.000Z");
  assert.equal(result.value[0].freshness, "fresh");
});

test("Finnhub candle rejects missing data, malformed arrays, timestamps and resolutions", () => {
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      { s: "no_data" },
      createConfiguration(),
    ),
    { success: false, error: "candle_unavailable" },
  );
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "30m",
      { s: "ok" },
      createConfiguration(),
    ),
    { success: false, error: "unsupported_candle_resolution" },
  );
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      {
        s: "ok",
        c: ["2500"],
        o: ["2490"],
        h: ["2510"],
        l: ["2485"],
        t: ["invalid"],
        v: ["123"],
      },
      createConfiguration(),
    ),
    { success: false, error: "malformed_provider_response" },
  );
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      {
        s: "ok",
        c: ["2500"],
        o: ["2490"],
        h: ["2510"],
        l: ["2485"],
        t: ["1760000000"],
        v: ["123", "456"],
      },
      createConfiguration(),
    ),
    { success: false, error: "malformed_provider_response" },
  );
});

test("Finnhub adapter rejects missing candle configuration and missing mapping", () => {
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      { s: "ok" },
      createConfiguration({ candle: undefined }),
    ),
    { success: false, error: "missing_candle_configuration" },
  );
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "BSE", symbol: "UNKNOWN" },
      "1d",
      { s: "ok" },
      createConfiguration(),
    ),
    { success: false, error: "unsupported_instrument" },
  );
});

test("Finnhub adapter HTTP behavior uses injected fetchers only", async () => {
  const adapter = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response("{}", { status: 429 }),
  );
  assert.deepEqual(
    await adapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    { success: false, error: "provider_rate_limited" },
  );

  const missingTokenAdapter = createFinnhubAdapter(
    createConfiguration({ token: " " }),
    async () => {
      throw new Error("fetcher should not be called");
    },
  );
  assert.deepEqual(
    await missingTokenAdapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    { success: false, error: "missing_token" },
  );
});

test("Finnhub adapter requires fetch injection at construction", () => {
  assert.throws(
    () => createFinnhubAdapter(createConfiguration(), undefined as unknown as typeof fetch),
    /fetch implementation must be explicitly injected/,
  );
});

test("Finnhub candle adapter rejects Unix seconds outside the UTC Date range before fetching", async () => {
  let calls = 0;
  const adapter = createFinnhubAdapter(createConfiguration(), async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  });
  assert.deepEqual(
    await adapter.fetchCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      { from: 8_640_000_000_001, to: 8_640_000_000_002 },
    ),
    { success: false, error: "invalid_candle_range" },
  );
  assert.equal(calls, 0);
});

test("Finnhub adapter reports HTTP authentication, server, and malformed JSON failures", async () => {
  for (const status of [401, 403]) {
    const adapter = createFinnhubAdapter(
      createConfiguration(),
      async () => new Response("{}", { status }),
    );
    assert.deepEqual(
      await adapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
      { success: false, error: "provider_authentication_error" },
    );
  }

  const serverAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response("{}", { status: 503 }),
  );
  assert.deepEqual(
    await serverAdapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    { success: false, error: "provider_http_error" },
  );

  const malformedAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response("{bad-json", { status: 200 }),
  );
  assert.deepEqual(
    await malformedAdapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    { success: false, error: "malformed_provider_response" },
  );
});

test("Finnhub adapter reports fetch rejection, timeout and abort failures", async () => {
  const networkAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () => {
      throw new Error("network down");
    },
  );
  assert.deepEqual(
    await networkAdapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    { success: false, error: "provider_http_error" },
  );

  for (const name of ["TimeoutError", "AbortError"]) {
    const timedAdapter = createFinnhubAdapter(
      createConfiguration(),
      async () => {
        const error = new Error(name);
        error.name = name;
        throw error;
      },
    );
    assert.deepEqual(
      await timedAdapter.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
      { success: false, error: "provider_timeout" },
    );
  }
});

test("unverified entitlement prevents quote and candle normalization", () => {
  const unverifiedConfiguration = createConfiguration({
    quote: {
      providerTimestampUnit: "unix_seconds",
      dataMode: "delayed",
      freshness: "stale",
      volumeUnit: "SHARES",
      entitlement: {
        status: "unverified",
        reason: "finnhub_nse_bse_entitlement_not_verified",
      },
    },
    candle: {
      providerTimestampUnit: "unix_seconds",
      dataMode: "end_of_day",
      volumeUnit: "SHARES",
      resolutionMap: { "1d": "D" },
      entitlement: {
        status: "unverified",
        reason: "finnhub_nse_bse_entitlement_not_verified",
      },
    },
  });
  assert.deepEqual(
    normalizeFinnhubQuote(
      { exchange: "NSE", symbol: "RELIANCE" },
      { c: "2500", o: "2490", h: "2510", l: "2485", pc: "2488", t: "1760000000", v: "123" },
      new Date("2026-01-02T03:04:06Z"),
      unverifiedConfiguration,
    ),
    { success: false, error: "entitlement_unverified" },
  );
  assert.deepEqual(
    normalizeFinnhubCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      { s: "ok", c: ["2500"], o: ["2490"], h: ["2510"], l: ["2485"], t: ["1760000000"], v: ["123"] },
      unverifiedConfiguration,
    ),
    { success: false, error: "entitlement_unverified" },
  );
});

test("verified entitlement evidence requires valid official metadata", () => {
  const validEvidence = {
    status: "verified" as const,
    sourceUrl: "https://docs.finnhub.io/docs/api/quote",
    verifiedAt: "2026-01-01T00:00:00Z",
    verifiedBy: "operator-1",
    accountPlan: "account-plan-id",
    exchange: "NSE" as const,
    capability: "quote" as const,
    dataMode: "delayed" as const,
  };
  for (const evidence of [
    validEvidence,
  ]) {
    assert.deepEqual(
      normalizeFinnhubQuote(
        { exchange: "NSE", symbol: "RELIANCE" },
        { c: "2500", o: "2490", h: "2510", l: "2485", pc: "2488", t: "1760000000", v: "123" },
        new Date("2026-01-02T03:04:06Z"),
        createConfiguration({
          quote: {
            providerTimestampUnit: "unix_seconds",
            dataMode: "delayed",
            freshness: "stale",
            volumeUnit: "SHARES",
            entitlement: evidence,
          },
        }),
      ).success,
      true,
    );
  }

  const invalidEvidence = [
    { ...validEvidence, sourceUrl: "http://docs.finnhub.io/docs/api/quote" },
    { ...validEvidence, sourceUrl: "https://evil.example/finnhub" },
    { ...validEvidence, sourceUrl: "https://finnhub.io.evil.example/docs" },
    { ...validEvidence, verifiedAt: "not-a-date" },
    { ...validEvidence, verifiedBy: " " },
    { ...validEvidence, accountPlan: "" },
    { ...validEvidence, exchange: "BSE" as const },
    { ...validEvidence, capability: "historical" as const },
    { ...validEvidence, dataMode: "realtime" as const },
  ];
  for (const evidence of invalidEvidence) {
    assert.deepEqual(
      normalizeFinnhubQuote(
        { exchange: "NSE", symbol: "RELIANCE" },
        { c: "2500", o: "2490", h: "2510", l: "2485", pc: "2488", t: "1760000000", v: "123" },
        new Date("2026-01-02T03:04:06Z"),
        createConfiguration({
          quote: {
            providerTimestampUnit: "unix_seconds",
            dataMode: "delayed",
            freshness: "stale",
            volumeUnit: "SHARES",
            entitlement: evidence,
          },
        }),
      ),
      { success: false, error: "entitlement_unverified" },
    );
  }
});

test("malformed runtime entitlement values fail closed without throwing", () => {
  const malformedEntitlements: unknown[] = [
    null,
    undefined,
    "verified",
    42,
    [],
    {},
    {
      status: "verified",
      sourceUrl: "https://docs.finnhub.io/docs/api/quote",
      verifiedAt: "not-a-date",
      verifiedBy: "operator-1",
      accountPlan: "account-plan-id",
      exchange: "NSE",
      capability: "quote",
      dataMode: "delayed",
    },
  ];

  for (const entitlement of malformedEntitlements) {
    const configuration = createConfiguration({
      quote: {
        providerTimestampUnit: "unix_seconds",
        dataMode: "delayed",
        freshness: "stale",
        volumeUnit: "SHARES",
        entitlement: entitlement as FinnhubEntitlement,
      },
    });
    assert.doesNotThrow(() => {
      const result = normalizeFinnhubQuote(
        { exchange: "NSE", symbol: "RELIANCE" },
        { c: "2500", o: "2490", h: "2510", l: "2485", pc: "2488", t: "1760000000", v: "123" },
        new Date("2026-01-02T03:04:06Z"),
        configuration,
      );
      assert.deepEqual(result, { success: false, error: "entitlement_unverified" });
    });
  }
});

test("Finnhub adapter normalizes mocked HTTP quote and candle payloads", async () => {
  const quoteAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () =>
      new Response(JSON.stringify({
        c: 2500.25,
        o: 2490,
        h: 2510.5,
        l: 2485.1,
        pc: 2488.75,
        t: 1760000000,
        v: 123456,
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  const quoteResult = await quoteAdapter.fetchQuote({
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.equal(quoteResult.success, true);
  if (quoteResult.success) {
    assert.equal(quoteResult.value.lastTradedPricePaise, 250_025);
  }

  const candleAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () =>
      new Response(JSON.stringify({
        s: "ok",
        c: [2500.25],
        o: [2490],
        h: [2510.5],
        l: [2485.1],
        t: [1760000000],
        v: [123456],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  const candleResult = await candleAdapter.fetchCandles(
    { exchange: "NSE", symbol: "RELIANCE" },
    "1d",
    { from: 1759200000, to: 1760000000 },
  );
  assert.equal(candleResult.success, true);
  if (candleResult.success) {
    assert.equal(candleResult.value[0].closePaise, 250_025);
  }
});

test("Finnhub HTTP JSON parsing uses top-level values and rejects duplicate keys", async () => {
  const nestedAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response(
      '{"meta":{"c":999},"c":2500.25,"o":2490,"h":2510.5,"l":2485.1,"pc":2488.75,"t":1760000000,"v":123456}',
      { status: 200 },
    ),
  );
  const nestedResult = await nestedAdapter.fetchQuote({
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.equal(nestedResult.success, true);
  if (nestedResult.success) {
    assert.equal(nestedResult.value.lastTradedPricePaise, 250_025);
  }

  const duplicateAdapter = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response(
      '{"c":2500,"c":2600,"o":2490,"h":2510,"l":2485,"pc":2488,"t":1760000000,"v":123}',
      { status: 200 },
    ),
  );
  const duplicateResult = await duplicateAdapter.fetchQuote({
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.deepEqual(duplicateResult, {
    success: false,
    error: "malformed_provider_response",
  });
});

test("Finnhub candle parsing rejects duplicate array keys", async () => {
  for (const key of ["c", "h", "l", "o", "t", "v"]) {
    const otherArrays = {
      c: "[2500]",
      h: "[2510]",
      l: "[2485]",
      o: "[2490]",
      t: "[1760000000]",
      v: "[123]",
    };
    const duplicateValues = { ...otherArrays, [key]: `[${key === "t" ? "1760000001" : "1"}]` };
    const body =
      `{"s":"ok",${Object.entries(duplicateValues).map(([name, value]) =>
        `"${name}":${value}`).join(",")},${JSON.stringify(key)}:${duplicateValues[key as keyof typeof duplicateValues]}}`;
    const adapter = createFinnhubAdapter(
      createConfiguration(),
      async () => new Response(body, { status: 200 }),
    );
    const result = await adapter.fetchCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      { from: 1759200000, to: 1760000000 },
    );
    assert.deepEqual(result, {
      success: false,
      error: "malformed_provider_response",
    });
  }
});

test("Finnhub JSON parser rejects mixed and object top-level duplicates but allows nested duplicates", async () => {
  const mixedDuplicate = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response(
      '{"c":2500,"c":{"nested":2600},"o":2490,"h":2510,"l":2485,"pc":2488,"t":1760000000,"v":123}',
      { status: 200 },
    ),
  );
  assert.deepEqual(
    await mixedDuplicate.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    { success: false, error: "malformed_provider_response" },
  );

  const nestedDuplicate = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response(
      '{"meta":{"c":1,"c":2},"c":2500,"o":2490,"h":2510,"l":2485,"pc":2488,"t":1760000000,"v":123}',
      { status: 200 },
    ),
  );
  const nestedResult = await nestedDuplicate.fetchQuote({
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.equal(nestedResult.success, true);

  const nestedAndTopLevel = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response(
      '{"meta":{"c":1},"c":2500,"o":2490,"h":2510,"l":2485,"pc":2488,"t":1760000000,"v":123}',
      { status: 200 },
    ),
  );
  const nestedAndTopLevelResult = await nestedAndTopLevel.fetchQuote({
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.equal(nestedAndTopLevelResult.success, true);
});

test("Finnhub valid candle arrays still normalize through the duplicate detector", async () => {
  const adapter = createFinnhubAdapter(
    createConfiguration(),
    async () => new Response(
      '{"s":"ok","c":[2500],"h":[2510],"l":[2485],"o":[2490],"t":[1760000000],"v":[123]}',
      { status: 200 },
    ),
  );
  const result = await adapter.fetchCandles(
    { exchange: "NSE", symbol: "RELIANCE" },
    "1d",
    { from: 1759200000, to: 1760000000 },
  );
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.value[0].closePaise, 250_000);
  }
});

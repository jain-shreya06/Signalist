import assert from "node:assert/strict";
import test from "node:test";
import {
  createMarketDataService,
  MarketDataServiceError,
  type MarketDataProvider,
  type MarketDataProviderResult,
} from "../server/src/services/market-data.service.ts";
import type {
  HistoricalCandle,
  InstrumentIdentity,
  NormalizedQuote,
} from "../server/src/domain/market-data/market-data.types.ts";

const AVAILABLE_QUOTE: NormalizedQuote = {
  exchange: "NSE",
  symbol: "RELIANCE",
  currency: "INR",
  providerId: "mock",
  providerAt: new Date("2026-01-02T03:04:05Z"),
  fetchedAt: new Date("2026-01-02T03:04:06Z"),
  dataMode: "delayed",
  freshness: "fresh",
  lastTradedPricePaise: 250_025,
  openPaise: 249_000,
  highPaise: 251_050,
  lowPaise: 248_510,
  previousClosePaise: 248_875,
  volume: { value: 123456, unit: "SHARES" },
};

const CANDLE: HistoricalCandle = {
  exchange: "NSE",
  symbol: "RELIANCE",
  currency: "INR",
  timestamp: new Date("2026-01-02T03:45:00Z"),
  fetchedAt: new Date("2026-01-02T03:45:01Z"),
  interval: "1d",
  openPaise: 249_000,
  highPaise: 251_050,
  lowPaise: 248_510,
  closePaise: 250_025,
  volume: { value: 123456, unit: "SHARES" },
  providerId: "mock",
  providerInstrumentId: "MOCK.RELIANCE",
  dataMode: "end_of_day",
  freshness: "fresh",
};

function quoteProvider(
  quoteResult: MarketDataProviderResult<NormalizedQuote>,
): MarketDataProvider {
  return {
    async fetchQuote() {
      return quoteResult;
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
}

test("service construction accepts an injected provider", () => {
  const service = createMarketDataService(quoteProvider({
    success: true,
    value: AVAILABLE_QUOTE,
  }));
  assert.equal(service instanceof Object, true);
});

test("service delegates valid quote requests and passes canonical data through", async () => {
  let received: InstrumentIdentity | undefined;
  const provider: MarketDataProvider = {
    async fetchQuote(instrument) {
      received = instrument;
      return { success: true, value: AVAILABLE_QUOTE };
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider, {
    clock: () => new Date(AVAILABLE_QUOTE.fetchedAt),
  });
  const result = await service.fetchQuote({ exchange: " nse ", symbol: " reliance " });
  assert.deepEqual(received, { exchange: "NSE", symbol: "RELIANCE" });
  assert.deepEqual(result, AVAILABLE_QUOTE);
});

test("service rejects quote event and retrieval timestamps later than its clock", async () => {
  const now = new Date("2026-01-02T03:04:06Z");
  const futureQuotes: NormalizedQuote[] = [
    {
      ...AVAILABLE_QUOTE,
      providerAt: new Date(now.getTime() + 1),
      fetchedAt: new Date(now.getTime() + 2),
    },
    {
      ...AVAILABLE_QUOTE,
      fetchedAt: new Date(now.getTime() + 1),
    },
  ];

  for (const quote of futureQuotes) {
    const service = createMarketDataService(quoteProvider({ success: true, value: quote }), {
      clock: () => new Date(now),
    });
    await assert.rejects(
      service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
      (error: unknown) => error instanceof MarketDataServiceError && error.code === "MALFORMED_PROVIDER_RESPONSE",
    );
  }
});

test("service delegates valid candle requests and passes canonical candles through", async () => {
  let received: {
    instrument: InstrumentIdentity;
    interval: "1d";
    range: Readonly<{ from: number; to: number }>;
  } | undefined;
  const provider: MarketDataProvider = {
    async fetchQuote() {
      return { success: true, value: AVAILABLE_QUOTE };
    },
    async fetchCandles(instrument, interval, range) {
      received = { instrument, interval, range };
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider, {
    clock: () => new Date(CANDLE.fetchedAt),
  });
  const range = Object.freeze({ from: 1767325499, to: 1767325501 });
  const result = await service.fetchCandles(
    { exchange: "NSE", symbol: "RELIANCE" },
    "1d",
    range,
  );
  assert.deepEqual(received, {
    instrument: { exchange: "NSE", symbol: "RELIANCE" },
    interval: "1d",
    range,
  });
  assert.deepEqual(result, [CANDLE]);
});

test("invalid instruments are rejected before provider invocation", async () => {
  let calls = 0;
  const provider: MarketDataProvider = {
    async fetchQuote() {
      calls += 1;
      return { success: true, value: AVAILABLE_QUOTE };
    },
    async fetchCandles() {
      calls += 1;
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider);
  await assert.rejects(
    service.fetchQuote({ exchange: "NYSE", symbol: "AAPL" }),
    (error: unknown) =>
      error instanceof MarketDataServiceError &&
      error.code === "INVALID_INSTRUMENT",
  );
  await assert.rejects(
    service.fetchCandles(
      { exchange: "NSE", symbol: "BAD/NAME" },
      "1d",
      { from: 1, to: 2 },
    ),
    (error: unknown) =>
      error instanceof MarketDataServiceError &&
      error.code === "INVALID_INSTRUMENT",
  );
  assert.equal(calls, 0);
});

test("provider failures translate into stable service errors", async () => {
  const cases: Array<[
    "unsupported_instrument" | "mapping_not_found" | "entitlement_unverified" |
      "provider_rate_limited" | "provider_unavailable" | "malformed_provider_response" |
      "quote_unavailable" | "provider_http_error" | "provider_timeout" |
      "provider_authentication_error" | "missing_token" | "unsupported_exchange",
    "UNSUPPORTED_INSTRUMENT" | "PROVIDER_MAPPING_NOT_FOUND" |
      "ENTITLEMENT_UNVERIFIED" | "PROVIDER_RATE_LIMITED" |
      "PROVIDER_UNAVAILABLE" | "PROVIDER_TIMEOUT" |
      "PROVIDER_AUTHENTICATION_FAILED" | "PROVIDER_CONFIGURATION_INVALID" |
      "MALFORMED_PROVIDER_RESPONSE" |
      "QUOTE_UNAVAILABLE",
  ]> = [
    ["unsupported_instrument", "UNSUPPORTED_INSTRUMENT"],
    ["unsupported_exchange", "UNSUPPORTED_INSTRUMENT"],
    ["mapping_not_found", "PROVIDER_MAPPING_NOT_FOUND"],
    ["mapping_not_found", "PROVIDER_MAPPING_NOT_FOUND"],
    ["entitlement_unverified", "ENTITLEMENT_UNVERIFIED"],
    ["provider_rate_limited", "PROVIDER_RATE_LIMITED"],
    ["provider_unavailable", "PROVIDER_UNAVAILABLE"],
    ["provider_http_error", "PROVIDER_UNAVAILABLE"],
    ["provider_timeout", "PROVIDER_TIMEOUT"],
    ["provider_authentication_error", "PROVIDER_AUTHENTICATION_FAILED"],
    ["missing_token", "PROVIDER_CONFIGURATION_INVALID"],
    ["malformed_provider_response", "MALFORMED_PROVIDER_RESPONSE"],
    ["quote_unavailable", "QUOTE_UNAVAILABLE"],
  ];

  for (const [providerError, serviceCode] of cases) {
    const service = createMarketDataService(quoteProvider({
      success: false,
      error: providerError,
    }));
    await assert.rejects(
      service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
      (error: unknown) =>
        error instanceof MarketDataServiceError &&
        error.code === serviceCode,
    );
  }
});

test("adapter mapping and configuration failures translate safely", async () => {
  const cases: Array<[
    "malformed_mapping_configuration" | "duplicate_mapping" |
      "mapping_configuration_conflict" | "provider_instrument_id_conflict",
  ]> = [
    ["malformed_mapping_configuration"],
    ["duplicate_mapping"],
    ["mapping_configuration_conflict"],
    ["provider_instrument_id_conflict"],
  ];
  for (const [providerError] of cases) {
    const service = createMarketDataService(quoteProvider({
      success: false,
      error: providerError,
    }));
    await assert.rejects(
      service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
      (error: unknown) =>
        error instanceof MarketDataServiceError &&
        error.code === "PROVIDER_MAPPING_NOT_FOUND",
    );
  }

  for (const providerError of [
    "missing_quote_configuration",
    "missing_candle_configuration",
  ] as const) {
    const service = createMarketDataService(quoteProvider({
      success: false,
      error: providerError,
    }));
    await assert.rejects(
      service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
      (error: unknown) =>
        error instanceof MarketDataServiceError &&
        error.code === "PROVIDER_CONFIGURATION_INVALID",
    );
  }
});

test("unsupported resolution and candle failures translate correctly", async () => {
  const provider: MarketDataProvider = {
    async fetchQuote() {
      return { success: true, value: AVAILABLE_QUOTE };
    },
    async fetchCandles() {
      return { success: false, error: "unsupported_candle_resolution" };
    },
  };
  const service = createMarketDataService(provider, {
    clock: () => new Date(AVAILABLE_QUOTE.fetchedAt),
  });
  await assert.rejects(
    service.fetchCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "30m",
      { from: 1, to: 2 },
    ),
    (error: unknown) =>
      error instanceof MarketDataServiceError &&
      error.code === "UNSUPPORTED_CANDLE_RESOLUTION",
  );
});

test("invalid candle intervals are rejected before provider invocation", async () => {
  let calls = 0;
  const provider: MarketDataProvider = {
    async fetchQuote() {
      return { success: true, value: AVAILABLE_QUOTE };
    },
    async fetchCandles() {
      calls += 1;
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider, {
    clock: () => new Date(AVAILABLE_QUOTE.fetchedAt),
  });
  for (const interval of ["ticks", "", null, 1, undefined]) {
    await assert.rejects(
      service.fetchCandles(
        { exchange: "NSE", symbol: "RELIANCE" },
        interval as never,
        { from: 1, to: 2 },
      ),
      (error: unknown) =>
        error instanceof MarketDataServiceError &&
        error.code === "INVALID_CANDLE_INTERVAL",
    );
  }
  assert.equal(calls, 0);
});

test("unrepresentable Unix candle ranges are rejected before provider invocation", async () => {
  let calls = 0;
  const service = createMarketDataService({
    async fetchQuote() { return { success: true, value: AVAILABLE_QUOTE }; },
    async fetchCandles() {
      calls += 1;
      return { success: true, value: [CANDLE] };
    },
  });
  await assert.rejects(
    service.fetchCandles(
      { exchange: "NSE", symbol: "RELIANCE" },
      "1d",
      { from: 8_640_000_000_001, to: 8_640_000_000_002 },
    ),
    (error: unknown) => error instanceof MarketDataServiceError && error.code === "INVALID_CANDLE_RANGE",
  );
  assert.equal(calls, 0);
});

test("valid candle interval reaches the provider", async () => {
  let receivedInterval: unknown;
  const provider: MarketDataProvider = {
    async fetchQuote() {
      return { success: true, value: AVAILABLE_QUOTE };
    },
    async fetchCandles(_instrument, interval) {
      receivedInterval = interval;
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider);
  await service.fetchCandles(
    { exchange: "NSE", symbol: "RELIANCE" },
    "1d",
    { from: 1767325500, to: 1767325501 },
  );
  assert.equal(receivedInterval, "1d");
});

test("unknown provider exceptions become provider unavailable", async () => {
  const provider: MarketDataProvider = {
    async fetchQuote() {
      throw new Error("provider internal detail");
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider);
  await assert.rejects(
    service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    (error: unknown) =>
      error instanceof MarketDataServiceError &&
      error.code === "PROVIDER_UNAVAILABLE" &&
      error.message === "The market-data provider is temporarily unavailable.",
  );
});

test("unknown provider exceptions do not expose raw details or public causes", async () => {
  const secretText = "secret-token=top-secret provider=Finnhub";
  const provider: MarketDataProvider = {
    async fetchQuote() {
      throw new Error(secretText);
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createMarketDataService(provider);
  await assert.rejects(
    service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    (error: unknown) => {
      if (!(error instanceof MarketDataServiceError)) return false;
      const publicProperties = {
        code: error.code,
        message: error.message,
        cause: Reflect.get(error, "cause"),
      };
      assert.equal(publicProperties.code, "PROVIDER_UNAVAILABLE");
      assert.equal(publicProperties.message, "The market-data provider is temporarily unavailable.");
      assert.equal(publicProperties.cause, undefined);
      assert.doesNotMatch(JSON.stringify(publicProperties), /top-secret|Finnhub|secret-token/);
      return true;
    },
  );
});

test("malformed provider canonical results are rejected", async () => {
  const service = createMarketDataService(quoteProvider({
    success: true,
    value: {
      ...AVAILABLE_QUOTE,
      lastTradedPricePaise: -1,
    },
  }));
  await assert.rejects(
    service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    (error: unknown) =>
      error instanceof MarketDataServiceError &&
      error.code === "MALFORMED_PROVIDER_RESPONSE",
  );
});

test("service does not substitute empty data and does not mutate inputs or canonical values", async () => {
  const quote = Object.freeze({
    ...AVAILABLE_QUOTE,
    volume: Object.freeze({ ...AVAILABLE_QUOTE.volume }),
  });
  const instrument = Object.freeze({ exchange: "NSE", symbol: "RELIANCE" });
  const provider: MarketDataProvider = {
    async fetchQuote(receivedInstrument) {
      assert.equal(receivedInstrument.exchange, "NSE");
      return { success: true, value: quote };
    },
    async fetchCandles() {
      return { success: false, error: "candle_unavailable" };
    },
  };
  const service = createMarketDataService(provider, {
    clock: () => new Date(AVAILABLE_QUOTE.fetchedAt),
  });
  assert.deepEqual(await service.fetchQuote(instrument), quote);

  await assert.rejects(
    service.fetchCandles(instrument, "1d", { from: 1, to: 2 }),
    (error: unknown) =>
      error instanceof MarketDataServiceError &&
      error.code === "CANDLE_UNAVAILABLE",
  );
  assert.deepEqual(instrument, { exchange: "NSE", symbol: "RELIANCE" });
  assert.deepEqual(quote.volume, { value: 123456, unit: "SHARES" });
});

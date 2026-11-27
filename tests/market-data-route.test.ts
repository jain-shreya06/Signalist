import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import {
  createMarketDataRouteHandlers,
  type MarketDataRouteHandlers,
} from "../server/src/routes/market-data.route.ts";
import {
  MarketDataService,
  MarketDataServiceError,
  type MarketDataProvider,
} from "../server/src/services/market-data.service.ts";
import type {
  HistoricalCandle,
  NormalizedQuote,
} from "../server/src/domain/market-data/market-data.types.ts";

type FakeResponse = {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  setHeader(name: string, value: string): FakeResponse;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

function invoke(
  handler: Parameters<MarketDataRouteHandlers["getQuote"]>[0] extends never ? never : (request: Request, response: Response) => unknown,
  query: unknown,
): Promise<FakeResponse> {
  const response: FakeResponse = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const request = {
    query,
  } as unknown as Request;
  return Promise.resolve(handler(request, response as unknown as Response)).then(() => response);
}

const QUOTE: NormalizedQuote = {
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
  timestamp: new Date("2026-01-02T03:04:05Z"),
  fetchedAt: new Date("2026-01-02T03:04:06Z"),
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

function createService(provider: MarketDataProvider): MarketDataService {
  return new MarketDataService(provider, {
    clock: () => new Date(QUOTE.fetchedAt),
  });
}

test("quote route returns canonical normalized data", async () => {
  let receivedInstrument: unknown;
  const service = createService({
    async fetchQuote(instrument) {
      receivedInstrument = instrument;
      return { success: true, value: QUOTE };
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  });
  const handlers = createMarketDataRouteHandlers({
    getSession: async () => ({ user: { id: "user-1" } }),
    marketDataService: service,
  });
  const response = await invoke(handlers.getQuote as never, {
    exchange: "nse",
    symbol: " reliance ",
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(receivedInstrument, { exchange: "NSE", symbol: "RELIANCE" });
  assert.equal((response.body as Record<string, unknown>).lastTradedPricePaise, 250_025);
  assert.equal((response.body as Record<string, unknown>).providerAt, "2026-01-02T03:04:05.000Z");
});

test("quote route exposes the reason when a stale cached quote is returned", async () => {
  const staleQuote = {
    ...QUOTE,
    freshness: "stale" as const,
    staleReason: "provider_rate_limited" as const,
  };
  const service = createService({
    async fetchQuote() {
      return { success: true, value: staleQuote };
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  });
  const handlers = createMarketDataRouteHandlers({
    getSession: async () => ({ user: { id: "user-1" } }),
    marketDataService: service,
  });

  const response = await invoke(handlers.getQuote as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
  });

  assert.equal(response.statusCode, 200);
  assert.equal((response.body as Record<string, unknown>).freshness, "stale");
  assert.equal((response.body as Record<string, unknown>).staleReason, "provider_rate_limited");
});

test("candles route validates interval and range and returns canonical candles", async () => {
  let receivedRange: unknown;
  const service = createService({
    async fetchQuote() {
      return { success: true, value: QUOTE };
    },
    async fetchCandles(_instrument, _interval, range) {
      receivedRange = range;
      return { success: true, value: [{ ...CANDLE, exchange: "BSE", symbol: "500325" }] };
    },
  });
  const handlers = createMarketDataRouteHandlers({
    getSession: async () => ({ user: { id: "user-1" } }),
    marketDataService: service,
  });
  const response = await invoke(handlers.getCandles as never, {
    exchange: "BSE",
    symbol: "500325",
    interval: "1d",
    from: "1767323044",
    to: "1767323046",
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(receivedRange, { from: 1767323044, to: 1767323046 });
  assert.equal(Array.isArray(response.body), true);
  assert.equal((response.body as Array<Record<string, unknown>>)[0].interval, "1d");
});

test("invalid quote and candle parameters do not invoke the service", async () => {
  let calls = 0;
  const service = {
    async fetchQuote() {
      calls += 1;
      return QUOTE;
    },
    async fetchCandles() {
      calls += 1;
      return [CANDLE];
    },
  } as unknown as MarketDataService;
  const handlers = createMarketDataRouteHandlers({
    getSession: async () => ({ user: { id: "user-1" } }),
    marketDataService: service,
  });

  assert.equal((await invoke(handlers.getQuote as never, { exchange: "NYSE", symbol: "AAPL" })).statusCode, 400);
  assert.equal((await invoke(handlers.getQuote as never, { exchange: "NSE", symbol: "BAD/NAME" })).statusCode, 400);
  assert.equal((await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "ticks",
    from: "1",
    to: "2",
  })).statusCode, 400);
  assert.equal((await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "1d",
    from: "2",
    to: "1",
  })).statusCode, 400);
  assert.equal((await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "1d",
    from: "2",
    to: "2",
  })).statusCode, 400);
  assert.equal((await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "1d",
    from: "-1",
    to: "2",
  })).statusCode, 400);
  assert.equal((await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "1d",
    from: "1.5",
    to: "2",
  })).statusCode, 400);
  assert.equal((await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "1d",
    from: "8640000000001",
    to: "8640000000002",
  })).statusCode, 400);
  assert.equal(calls, 0);
});

test("equal candle range endpoints are rejected before invoking the service", async () => {
  let calls = 0;
  const handlers = createMarketDataRouteHandlers({
    getSession: async () => ({ user: { id: "user-1" } }),
    marketDataService: {
      async fetchQuote() {
        calls += 1;
        return QUOTE;
      },
      async fetchCandles() {
        calls += 1;
        return [CANDLE];
      },
    } as unknown as MarketDataService,
  });

  const response = await invoke(handlers.getCandles as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
    interval: "1d",
    from: "1767325500",
    to: "1767325500",
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, { error: "invalid_candle_range" });
  assert.equal(calls, 0);
});

test("known service errors map to safe HTTP responses", async () => {
  const cases: Array<[MarketDataServiceError["code"], number, string]> = [
    ["INVALID_INSTRUMENT", 400, "invalid_instrument"],
    ["INVALID_CANDLE_INTERVAL", 400, "invalid_candle_interval"],
    ["UNSUPPORTED_INSTRUMENT", 404, "unsupported_instrument"],
    ["PROVIDER_MAPPING_NOT_FOUND", 404, "provider_mapping_not_found"],
    ["ENTITLEMENT_UNVERIFIED", 503, "market_data_entitlement_unverified"],
    ["PROVIDER_CONFIGURATION_INVALID", 503, "market_data_provider_configuration_invalid"],
    ["PROVIDER_AUTHENTICATION_FAILED", 502, "market_data_provider_authentication_failed"],
    ["PROVIDER_TIMEOUT", 503, "market_data_provider_timeout"],
    ["PROVIDER_UNAVAILABLE", 503, "market_data_unavailable"],
    ["PROVIDER_RATE_LIMITED", 429, "provider_rate_limited"],
    ["MALFORMED_PROVIDER_RESPONSE", 502, "provider_response_malformed"],
    ["QUOTE_UNAVAILABLE", 404, "quote_unavailable"],
    ["CANDLE_UNAVAILABLE", 404, "candle_unavailable"],
    ["INVALID_CANDLE_RANGE", 400, "invalid_candle_range"],
    ["CANDLE_RANGE_TOO_LARGE", 400, "candle_range_too_large"],
    ["UNSUPPORTED_CANDLE_RESOLUTION", 400, "unsupported_candle_resolution"],
  ];
  for (const [code, status, error] of cases) {
    const provider: MarketDataProvider = {
      async fetchQuote() {
        throw new MarketDataServiceError(code);
      },
      async fetchCandles() {
        throw new MarketDataServiceError(code);
      },
    };
    const handlers = createMarketDataRouteHandlers({
      getSession: async () => ({ user: { id: "user-1" } }),
      marketDataService: new MarketDataService(provider),
    });
    const response = await invoke(handlers.getQuote as never, {
      exchange: "NSE",
      symbol: "RELIANCE",
    });
    assert.equal(response.statusCode, status);
    assert.deepEqual(response.body, { error });
  }
});

test("unauthenticated and unknown service failures are safe", async () => {
  const provider: MarketDataProvider = {
    async fetchQuote() {
      throw new Error("secret provider details");
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
  const authenticatedHandlers = createMarketDataRouteHandlers({
    getSession: async () => ({ user: { id: "user-1" } }),
    marketDataService: new MarketDataService(provider),
  });
  const response = await invoke(authenticatedHandlers.getQuote as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: "market_data_unavailable" });
  assert.doesNotMatch(JSON.stringify(response.body), /secret provider details/);

  const unauthenticatedHandlers = createMarketDataRouteHandlers({
    getSession: async () => null,
    marketDataService: new MarketDataService(provider),
  });
  const unauthorized = await invoke(unauthenticatedHandlers.getQuote as never, {
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.equal(unauthorized.statusCode, 401);
  assert.deepEqual(unauthorized.body, { error: "unauthorized" });
});

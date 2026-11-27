import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { formatInrFromPaise } from "../client/src/portfolio/portfolio-api.ts";
import {
  fetchMarketDataCandles,
  fetchMarketDataQuote,
  inclusiveUtcDateRange,
  MarketDataApiError,
  marketDataErrorMessage,
  parseHistoricalCandles,
  parseMarketDataQuote,
  type HistoricalCandle,
  type HistoricalCandleRequest,
  type InstrumentIdentity,
  type MarketDataQuote,
} from "../client/src/market-data/market-data-api.ts";
import { MarketDataRequestController } from "../client/src/market-data/market-data-controller.ts";
import { HistoricalView, QuoteView } from "../client/src/market-data/market-data-views.tsx";

const instrument: InstrumentIdentity = { exchange: "NSE", symbol: "RELIANCE" };
const fetchedAt = "2026-01-02T03:45:01.000Z";
const providerAt = "2026-01-02T03:45:00.000Z";
const quote: MarketDataQuote = {
  exchange: "NSE",
  symbol: "RELIANCE",
  currency: "INR",
  providerId: "finnhub",
  providerAt,
  fetchedAt,
  dataMode: "delayed",
  freshness: "fresh",
  lastTradedPricePaise: 250_025,
  openPaise: 249_000,
  highPaise: 251_050,
  lowPaise: 248_510,
  previousClosePaise: 248_875,
  volume: { value: 123_456, unit: "SHARES" },
};
const candle: HistoricalCandle = {
  exchange: "NSE",
  symbol: "RELIANCE",
  currency: "INR",
  timestamp: providerAt,
  fetchedAt: "2026-01-02T03:45:01.000Z",
  interval: "1d",
  openPaise: 249_000,
  highPaise: 251_050,
  lowPaise: 248_510,
  closePaise: 250_025,
  volume: { value: 123_456, unit: "SHARES" },
  providerId: "finnhub",
  providerInstrumentId: "RELIANCE.NS",
  dataMode: "end_of_day",
  freshness: "fresh",
};
const candleRequest: HistoricalCandleRequest = {
  ...instrument,
  interval: "1d",
  from: Date.parse("2026-01-02T00:00:00.000Z") / 1000,
  to: Date.parse("2026-01-02T23:59:59.000Z") / 1000,
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function quoteState(
  data: MarketDataQuote,
  status: "loaded" | "loading" = "loaded",
) {
  return { status, request: instrument, data, error: null } as const;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

test("quote API uses the same-origin authenticated endpoint and validates a canonical INR quote", async () => {
  let path = "";
  let init: RequestInit | undefined;
  const result = await fetchMarketDataQuote(instrument, {
    fetcher: async (input, options) => {
      path = String(input);
      init = options;
      return jsonResponse(quote);
    },
  });

  assert.equal(path, "/api/market-data/quote?exchange=NSE&symbol=RELIANCE");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.deepEqual(init?.headers, { accept: "application/json" });
  assert.deepEqual(result, quote);
});

test("quote query parameters are safely encoded for valid punctuation in symbols", async () => {
  let path = "";
  const response = { ...quote, symbol: "M&M" };
  await fetchMarketDataQuote({ exchange: "nse" as "NSE", symbol: " m&m " }, {
    fetcher: async (input) => {
      path = String(input);
      return jsonResponse(response);
    },
  });
  assert.match(path, /symbol=M%26M$/);
});

test("historical API sends canonical range and accepts an ordered validated candle series", async () => {
  let path = "";
  let init: RequestInit | undefined;
  const result = await fetchMarketDataCandles(candleRequest, {
    fetcher: async (input, options) => {
      path = String(input);
      init = options;
      return jsonResponse([candle]);
    },
  });

  assert.equal(
    path,
    `/api/market-data/candles?exchange=NSE&symbol=RELIANCE&interval=1d&from=${candleRequest.from}&to=${candleRequest.to}`,
  );
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.deepEqual(result, [candle]);
});

test("inclusive UTC date ranges include the full end date and reject invalid ranges", () => {
  assert.deepEqual(inclusiveUtcDateRange("2026-01-01", "2026-01-02"), {
    from: Date.parse("2026-01-01T00:00:00.000Z") / 1000,
    to: Date.parse("2026-01-02T23:59:59.000Z") / 1000,
  });
  assert.equal(inclusiveUtcDateRange("2026-02-30", "2026-03-01"), null);
  assert.equal(inclusiveUtcDateRange("2026-01-02", "2026-01-01"), null);
  assert.equal(inclusiveUtcDateRange("", "2026-01-02"), null);
});

test("quote parser rejects wrong identity, currency, timestamps, paise, and volume units", () => {
  assert.equal(parseMarketDataQuote({ ...quote, exchange: "BSE" }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, currency: "USD" }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, providerAt: "yesterday" }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, lastTradedPricePaise: 1.5 }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, lastTradedPricePaise: 0 }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, highPaise: 248_509 }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, lowPaise: 249_001 }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, providerAt: "2026-01-02T03:45:02.000Z" }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, volume: { value: 123, unit: "LOTS" } }, instrument), null);
  assert.equal(parseMarketDataQuote({ ...quote, unexpected: "payload" }, instrument), null);
});

test("unavailable quote is a valid explicit state and cannot contain placeholder prices", () => {
  const unavailable: MarketDataQuote = {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "finnhub",
    providerAt: null,
    fetchedAt,
    dataMode: "delayed",
    freshness: "unavailable",
    lastTradedPricePaise: null,
    openPaise: null,
    highPaise: null,
    lowPaise: null,
    previousClosePaise: null,
    volume: null,
  };
  assert.deepEqual(parseMarketDataQuote(unavailable, instrument), unavailable);
  assert.equal(parseMarketDataQuote({ ...unavailable, lastTradedPricePaise: 0 }, instrument), null);
});

test("historical parser rejects unsorted, duplicate, out-of-range, or cross-instrument candles", () => {
  const later = {
    ...candle,
    timestamp: "2026-01-02T04:45:00.000Z",
    fetchedAt: "2026-01-02T04:45:01.000Z",
  };
  assert.deepEqual(parseHistoricalCandles([candle, later], candleRequest), [candle, later]);
  assert.equal(parseHistoricalCandles([later, candle], candleRequest), null);
  assert.equal(parseHistoricalCandles([candle, candle], candleRequest), null);
  assert.equal(parseHistoricalCandles([candle, { ...later, providerId: "another-provider" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([candle, { ...later, dataMode: "delayed" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, symbol: "TCS" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, timestamp: "2026-01-03T00:00:00.000Z" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, closePaise: 300_000 }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, closePaise: 0 }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, fetchedAt: "invalid" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, timestamp: "2026-01-02T04:45:00.000Z" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, providerId: "" }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, providerInstrumentId: " " }], candleRequest), null);
  assert.equal(parseHistoricalCandles([{ ...candle, freshness: "unavailable" as never }], candleRequest), null);
  assert.deepEqual(parseHistoricalCandles([], candleRequest), []);
});

test("invalid historical interval and range are rejected before the fetcher is invoked", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return jsonResponse([candle]);
  };
  await assert.rejects(
    fetchMarketDataCandles({ ...candleRequest, interval: "bad" as never }, { fetcher }),
    (error: unknown) => error instanceof MarketDataApiError && error.code === "invalid_candle_interval",
  );
  await assert.rejects(
    fetchMarketDataCandles({ ...candleRequest, to: candleRequest.from }, { fetcher }),
    (error: unknown) => error instanceof MarketDataApiError && error.code === "invalid_candle_range",
  );
  assert.equal(calls, 0);
});

test("safe API errors preserve known status codes without exposing unknown response content", async () => {
  const cases: Array<[number, unknown, string]> = [
    [400, { error: "invalid_instrument" }, "invalid_instrument"],
    [401, { error: "unauthorized" }, "unauthorized"],
    [404, { error: "quote_unavailable" }, "quote_unavailable"],
    [429, { error: "provider_rate_limited" }, "provider_rate_limited"],
    [502, { error: "provider_response_malformed" }, "provider_response_malformed"],
    [503, { error: "market_data_entitlement_unverified" }, "market_data_entitlement_unverified"],
    [503, { message: "secret provider diagnostic" }, "http_error"],
  ];
  for (const [status, payload, expectedCode] of cases) {
    await assert.rejects(
      fetchMarketDataQuote(instrument, { fetcher: async () => jsonResponse(payload, status) }),
      (error: unknown) => {
        assert.ok(error instanceof MarketDataApiError);
        assert.equal(error.status, status);
        assert.equal(error.code, expectedCode);
        assert.equal(marketDataErrorMessage(error).includes("secret provider diagnostic"), false);
        return true;
      },
    );
  }
});

test("network failures and malformed JSON return safe typed errors", async () => {
  await assert.rejects(
    fetchMarketDataQuote(instrument, { fetcher: async () => { throw new Error("credential=secret"); } }),
    (error: unknown) => error instanceof MarketDataApiError && error.code === "network_error" &&
      !marketDataErrorMessage(error).includes("secret"),
  );
  await assert.rejects(
    fetchMarketDataQuote(instrument, { fetcher: async () => new Response("{", { status: 200 }) }),
    (error: unknown) => error instanceof MarketDataApiError && error.code === "invalid_response",
  );
  await assert.rejects(
    fetchMarketDataQuote(instrument, { fetcher: async () => jsonResponse({ unexpected: "data" }) }),
    (error: unknown) => error instanceof MarketDataApiError && error.code === "invalid_response",
  );
});

test("quote and history controllers ignore superseded responses and abort prior requests", async () => {
  const oldRequest = deferred<MarketDataQuote>();
  const newRequest = deferred<MarketDataQuote>();
  const signals: AbortSignal[] = [];
  const controller = new MarketDataRequestController({
    quote: (requested, options) => {
      signals.push(options?.signal as AbortSignal);
      return requested.symbol === "OLDER" ? oldRequest.promise : newRequest.promise;
    },
    candles: async () => [],
  });
  const oldLoad = controller.loadQuote({ exchange: "NSE", symbol: "OLDER" });
  const newLoad = controller.loadQuote({ exchange: "NSE", symbol: "NEWER" });
  assert.equal(signals[0]?.aborted, true);

  newRequest.resolve({ ...quote, symbol: "NEWER" });
  await newLoad;
  oldRequest.resolve({ ...quote, symbol: "OLDER" });
  await oldLoad;
  assert.equal(controller.getSnapshot().quote.data?.symbol, "NEWER");
  assert.equal(controller.getSnapshot().quote.status, "loaded");
});

test("quote and historical request loading states are independent", async () => {
  const candleLoad = deferred<readonly HistoricalCandle[]>();
  const controller = new MarketDataRequestController({
    quote: async () => quote,
    candles: () => candleLoad.promise,
  });
  const candles = controller.loadCandles(candleRequest);
  await controller.loadQuote(instrument);
  assert.equal(controller.getSnapshot().quote.status, "loaded");
  assert.equal(controller.getSnapshot().candles.status, "loading");
  candleLoad.resolve([candle]);
  await candles;
  assert.equal(controller.getSnapshot().candles.status, "loaded");
});

test("unmount cancellation invalidates late responses and does not retry automatically", async () => {
  const request = deferred<MarketDataQuote>();
  let calls = 0;
  const controller = new MarketDataRequestController({
    quote: () => { calls += 1; return request.promise; },
    candles: async () => [],
  });
  const load = controller.loadQuote(instrument);
  controller.cancelAll();
  request.resolve(quote);
  await load;
  assert.equal(controller.getSnapshot().quote.status, "idle");
  assert.equal(calls, 1);
});

test("quote view renders safe INR values, explicit mode, and stale timestamp/reason", () => {
  assert.equal(formatInrFromPaise(quote.lastTradedPricePaise!), "\u20b92,500.25");
  const stale: MarketDataQuote = {
    ...quote,
    freshness: "stale",
    dataMode: "delayed",
    staleReason: "provider_rate_limited",
  };
  const html = renderToStaticMarkup(createElement(QuoteView, { state: quoteState(stale) }));
  assert.match(html, /Stale quote/);
  assert.match(html, /latest provider refresh was rate limited/);
  assert.match(html, /2 Jan 2026/);
  assert.match(html, /Delayed/);
  assert.doesNotMatch(html, /Real-time/);
  assert.match(html, /\u20b92,500\.25/);
  assert.match(html, /1,23,456 shares/);
});

test("quote view presents loading, unavailable, entitlement, auth, and rate-limit states safely", () => {
  const loadingHtml = renderToStaticMarkup(createElement(QuoteView, {
    state: { status: "loading", request: instrument, data: null, error: null },
  }));
  assert.match(loadingHtml, /Loading quote/);

  const unavailable: MarketDataQuote = {
    exchange: "NSE", symbol: "RELIANCE", currency: "INR", providerId: "finnhub", providerAt: null,
    fetchedAt, dataMode: "delayed", freshness: "unavailable", lastTradedPricePaise: null, openPaise: null,
    highPaise: null, lowPaise: null, previousClosePaise: null, volume: null,
  };
  const unavailableHtml = renderToStaticMarkup(createElement(QuoteView, { state: quoteState(unavailable) }));
  assert.match(unavailableHtml, /No price is being displayed/);
  assert.doesNotMatch(unavailableHtml, /Last traded price/);
  assert.doesNotMatch(unavailableHtml, /\u20b90\.00/);

  const cases: Array<[string, string]> = [
    ["market_data_entitlement_unverified", "access has not been verified"],
    ["unauthorized", "session has expired"],
    ["provider_rate_limited", "rate limited"],
  ];
  for (const [code, message] of cases) {
    const error = new MarketDataApiError(code as MarketDataApiError["code"], 503);
    const html = renderToStaticMarkup(createElement(QuoteView, {
      state: { status: "error", request: instrument, data: null, error },
    }));
    assert.match(html, new RegExp(message, "i"));
    assert.doesNotMatch(html, /provider payload|stack trace|credential/i);
  }
});

test("historical view renders ordered chart and explicit OHLCV provenance, and handles empty data", () => {
  const later = { ...candle, timestamp: "2026-01-02T04:45:00.000Z", closePaise: 250_100 };
  const html = renderToStaticMarkup(createElement(HistoricalView, {
    state: { status: "loaded", request: candleRequest, data: [candle, later], error: null },
  }));
  assert.match(html, /role="img"/);
  assert.match(html, /Time \(UTC\)/);
  assert.match(html, /Open \(INR\)/);
  assert.match(html, /1,23,456 shares/);
  assert.match(html, /End-of-day/);
  assert.match(html, /finnhub/);
  assert.ok(html.indexOf("3:45:00") < html.indexOf("4:45:00"));

  const emptyHtml = renderToStaticMarkup(createElement(HistoricalView, {
    state: { status: "loaded", request: candleRequest, data: [], error: null },
  }));
  assert.match(emptyHtml, /No historical candles were returned/);
  assert.doesNotMatch(emptyHtml, /candlestick/);
});

test("invalid historical response produces a safe error view rather than a partial chart", async () => {
  const invalid = { ...candle, volume: { value: -1, unit: "SHARES" } };
  await assert.rejects(
    fetchMarketDataCandles(candleRequest, { fetcher: async () => jsonResponse([candle, invalid]) }),
    (error: unknown) => error instanceof MarketDataApiError && error.code === "invalid_response",
  );

  const html = renderToStaticMarkup(createElement(HistoricalView, {
    state: {
      status: "error",
      request: candleRequest,
      data: null,
      error: new MarketDataApiError("invalid_response", 200),
    },
  }));
  assert.match(html, /couldn(?:&#x27;|')t be verified/i);
  assert.doesNotMatch(html, /Open \(INR\)/);
});
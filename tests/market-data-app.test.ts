import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createApp } from "../server/src/app.ts";
import type { HistoricalCandle, NormalizedQuote } from "../server/src/domain/market-data/market-data.types.ts";
import type { MarketDataProvider } from "../server/src/services/market-data.service.ts";

const fetchedAt = new Date();
const quote: NormalizedQuote = {
  exchange: "NSE", symbol: "RELIANCE", currency: "INR", providerId: "mock",
  providerAt: new Date(fetchedAt.getTime() - 1_000), fetchedAt,
  dataMode: "delayed", freshness: "fresh", lastTradedPricePaise: 250025,
  openPaise: 249000, highPaise: 251050, lowPaise: 248510, previousClosePaise: 248875,
  volume: { value: 123456, unit: "SHARES" },
};
const candle: HistoricalCandle = {
  exchange: "NSE", symbol: "RELIANCE", currency: "INR", timestamp: new Date("2026-01-02T03:45:00Z"),
  fetchedAt: new Date("2026-01-02T03:45:01Z"),
  interval: "1d", openPaise: 249000, highPaise: 251050, lowPaise: 248510, closePaise: 250025,
  volume: { value: 123456, unit: "SHARES" }, providerId: "mock", providerInstrumentId: "MOCK.RELIANCE",
  dataMode: "end_of_day", freshness: "stale",
};

async function withServer(app: ReturnType<typeof createApp>, run: (base: string) => Promise<void>) {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("mounted Express app registers authenticated quote and candle routes with no-store", async () => {
  let quoteCalls = 0;
  let candleCalls = 0;
  const provider: MarketDataProvider = {
    async fetchQuote() {
      quoteCalls += 1;
      return { success: true, value: quote };
    },
    async fetchCandles() {
      candleCalls += 1;
      return { success: true, value: [candle] };
    },
  };
  const app = createApp({
    getMarketDataSession: async () => ({ user: { id: "test-user" } }),
    marketDataProvider: provider,
  });
  await withServer(app, async (base) => {
    const quoteResponse = await fetch(`${base}/api/market-data/quote?exchange=NSE&symbol=RELIANCE`);
    assert.equal(quoteResponse.status, 200);
    assert.equal(quoteResponse.headers.get("cache-control"), "no-store");
    assert.equal(quoteResponse.headers.get("x-powered-by"), null);
    assert.equal((await quoteResponse.json() as Record<string, unknown>).symbol, "RELIANCE");
    assert.equal(quoteCalls, 1);

    const candleResponse = await fetch(`${base}/api/market-data/candles?exchange=NSE&symbol=RELIANCE&interval=1d&from=1767325499&to=1767325501`);
    assert.equal(candleResponse.status, 200);
    assert.equal(candleResponse.headers.get("cache-control"), "no-store");
    const candles = await candleResponse.json() as Array<Record<string, unknown>>;
    assert.equal(Array.isArray(candles), true);
    assert.equal(candles[0].currency, "INR");
    assert.equal(candles[0].providerId, "mock");
    assert.equal(candles[0].timestamp, candle.timestamp.toISOString());
    assert.equal(candleCalls, 1);
  });
});

test("mounted market-data routes reject unauthenticated requests before provider access", async () => {
  let calls = 0;
  const provider: MarketDataProvider = {
    async fetchQuote() { calls += 1; return { success: true, value: quote }; },
    async fetchCandles() { calls += 1; return { success: true, value: [candle] }; },
  };
  const app = createApp({ getMarketDataSession: async () => null, marketDataProvider: provider });
  await withServer(app, async (base) => {
    const urls = [
      `${base}/api/market-data/quote?exchange=NSE&symbol=RELIANCE`,
      `${base}/api/market-data/candles?exchange=NSE&symbol=RELIANCE&interval=1d&from=1767325499&to=1767325501`,
    ];
    for (const url of urls) {
      const response = await fetch(url);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "unauthorized" });
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  });
  assert.equal(calls, 0);
});

test("mounted market-data query validation rejects invalid requests before provider access", async () => {
  let calls = 0;
  const provider: MarketDataProvider = {
    async fetchQuote() {
      calls += 1;
      return { success: true, value: quote };
    },
    async fetchCandles() {
      calls += 1;
      return { success: true, value: [candle] };
    },
  };
  const app = createApp({
    getMarketDataSession: async () => ({ user: { id: "test-user" } }),
    marketDataProvider: provider,
  });
  await withServer(app, async (base) => {
    const responses = await Promise.all([
      fetch(`${base}/api/market-data/quote?exchange=NYSE&symbol=AAPL`),
      fetch(`${base}/api/market-data/candles?exchange=NSE&symbol=RELIANCE&interval=1d&from=1767325500&to=1767325500`),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [400, 400]);
    assert.deepEqual(await Promise.all(responses.map((response) => response.json())), [
      { error: "invalid_instrument" },
      { error: "invalid_candle_range" },
    ]);
  });
  assert.equal(calls, 0);
});

test("mounted default composition fails closed when entitlement is unverified", async () => {
  const app = createApp({ getMarketDataSession: async () => ({ user: { id: "test-user" } }) });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/market-data/quote?exchange=NSE&symbol=RELIANCE`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "market_data_entitlement_unverified" });

    const candleResponse = await fetch(`${base}/api/market-data/candles?exchange=NSE&symbol=RELIANCE&interval=1d&from=1767325499&to=1767325501`);
    assert.equal(candleResponse.status, 503);
    assert.deepEqual(await candleResponse.json(), { error: "market_data_entitlement_unverified" });
  });
});

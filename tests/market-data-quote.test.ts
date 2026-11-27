import assert from "node:assert/strict";
import test from "node:test";
import { createFinnhubAdapter } from "../server/src/providers/finnhub/finnhub.adapter.ts";
import type {
  FinnhubAdapterConfiguration,
  FinnhubEntitlement,
  FinnhubQuoteConfiguration,
} from "../server/src/providers/finnhub/finnhub.types.ts";
import {
  InMemoryQuoteCache,
  type QuoteCache,
  type QuoteCacheEntry,
} from "../server/src/services/market-data-quote-cache.ts";
import {
  createMarketDataService,
  MarketDataServiceError,
  type MarketDataProvider,
  type MarketDataProviderResult,
} from "../server/src/services/market-data.service.ts";
import type {
  DataMode,
  HistoricalCandle,
  InstrumentIdentity,
  NormalizedQuote,
} from "../server/src/domain/market-data/market-data.types.ts";

const START = new Date("2026-01-02T03:04:06Z");

function quote(
  symbol = "RELIANCE",
  dataMode: DataMode = "realtime",
  providerId = "mock",
  providerAt = new Date(START.getTime() - 1_000),
  fetchedAt = START,
): NormalizedQuote {
  return {
    exchange: "NSE",
    symbol,
    currency: "INR",
    providerId,
    providerAt,
    fetchedAt,
    dataMode,
    freshness: "fresh",
    lastTradedPricePaise: 250_025,
    openPaise: 249_000,
    highPaise: 251_050,
    lowPaise: 248_510,
    previousClosePaise: 248_875,
    volume: { value: 123_456, unit: "SHARES" },
  };
}

function unavailableQuote(
  dataMode: DataMode = "realtime",
  symbol = "RELIANCE",
  providerId = "mock",
): NormalizedQuote {
  return {
    exchange: "NSE",
    symbol,
    currency: "INR",
    providerId,
    providerAt: null,
    fetchedAt: START,
    dataMode,
    freshness: "unavailable",
    lastTradedPricePaise: null,
    openPaise: null,
    highPaise: null,
    lowPaise: null,
    previousClosePaise: null,
    volume: null,
  };
}

const CANDLE: HistoricalCandle = {
  exchange: "NSE",
  symbol: "RELIANCE",
  currency: "INR",
  timestamp: new Date("2026-01-02T03:00:00Z"),
  fetchedAt: new Date("2026-01-02T03:00:01Z"),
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
};

function provider(
  fetch: (instrument: InstrumentIdentity) => Promise<MarketDataProviderResult<NormalizedQuote>>,
  providerId?: string,
): MarketDataProvider {
  return {
    ...(providerId ? { providerId } : {}),
    fetchQuote: fetch,
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
}

function fixedClock() {
  let time = new Date(START);
  return {
    now: () => new Date(time),
    advance: (milliseconds: number) => {
      time = new Date(time.getTime() + milliseconds);
    },
  };
}

function createService(
  marketDataProvider: MarketDataProvider,
  options: Parameters<typeof createMarketDataService>[1] = {},
) {
  return createMarketDataService(marketDataProvider, {
    clock: () => new Date(START),
    ...options,
  });
}

function isServiceError(code: MarketDataServiceError["code"]) {
  return (error: unknown) => error instanceof MarketDataServiceError && error.code === code;
}

test("quote cache populates on miss and serves a validated fresh hit", async () => {
  let calls = 0;
  const clock = fixedClock();
  const service = createService(provider(async () => {
    calls += 1;
    return { success: true, value: quote() };
  }), { clock: clock.now });

  const first = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  const second = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(calls, 1);
  assert.equal(first.freshness, "fresh");
  assert.deepEqual(second, first);
});

test("quote cache refreshes deterministically after its configurable TTL", async () => {
  let calls = 0;
  const clock = fixedClock();
  const service = createService(provider(async () => {
    calls += 1;
    return { success: true, value: quote("RELIANCE", "realtime", "mock", clock.now(), clock.now()) };
  }), { clock: clock.now, cacheTtlMs: 1_000 });

  await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  clock.advance(1_000);
  await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(calls, 2);
});

test("bounded quote cache evicts the least-recently-used key", async () => {
  const calls = new Map<string, number>();
  const service = createService(provider(async ({ symbol }) => {
    calls.set(symbol, (calls.get(symbol) ?? 0) + 1);
    return { success: true, value: quote(symbol) };
  }), { maxCacheSize: 2 });

  await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  await service.fetchQuote({ exchange: "NSE", symbol: "TCS" });
  await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  await service.fetchQuote({ exchange: "NSE", symbol: "INFY" });
  await service.fetchQuote({ exchange: "NSE", symbol: "TCS" });

  assert.deepEqual(Object.fromEntries(calls), { RELIANCE: 1, TCS: 2, INFY: 1 });
});

test("provider, exchange, and symbol partitions do not share cached quotes", async () => {
  const cache = new InMemoryQuoteCache({ maxSize: 10 });
  let firstProviderCalls = 0;
  let secondProviderCalls = 0;
  const first = createService(provider(async ({ exchange, symbol }) => {
    firstProviderCalls += 1;
    return { success: true, value: { ...quote(symbol, "realtime", "provider-a"), exchange } };
  }, "provider-a"), { cache });
  const second = createService(provider(async ({ exchange, symbol }) => {
    secondProviderCalls += 1;
    return { success: true, value: { ...quote(symbol, "realtime", "provider-b"), exchange } };
  }, "provider-b"), { cache });

  await first.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  await second.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  await first.fetchQuote({ exchange: "NSE", symbol: "TCS" });
  await first.fetchQuote({ exchange: "BSE", symbol: "500325" });

  assert.equal(firstProviderCalls, 3);
  assert.equal(secondProviderCalls, 1);
});

test("malformed quote results are rejected and never cached", async () => {
  let calls = 0;
  const service = createService(provider(async () => {
    calls += 1;
    return {
      success: true,
      value: calls === 1 ? { ...quote(), lastTradedPricePaise: 1.5 } as unknown as NormalizedQuote : quote(),
    };
  }));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("MALFORMED_PROVIDER_RESPONSE"));
  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.freshness, "fresh");
  assert.equal(calls, 2);
});

test("concurrent requests for the same key share one provider request", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const service = createService(provider(async () => {
    calls += 1;
    markStarted();
    await gate;
    return { success: true, value: quote() };
  }));

  const first = service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  const second = service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  await started;
  assert.equal(calls, 1);
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, secondResult);
});

test("concurrent requests for different instruments remain independent", async () => {
  let calls = 0;
  const service = createService(provider(async ({ symbol }) => {
    calls += 1;
    return { success: true, value: quote(symbol) };
  }));

  await Promise.all([
    service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }),
    service.fetchQuote({ exchange: "NSE", symbol: "TCS" }),
  ]);

  assert.equal(calls, 2);
});

test("failed in-flight quote requests are removed so a later request can retry", async () => {
  let calls = 0;
  const service = createService(provider(async () => {
    calls += 1;
    return calls === 1
      ? { success: false, error: "provider_unavailable" }
      : { success: true, value: quote() };
  }));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("PROVIDER_UNAVAILABLE"));
  assert.equal((await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" })).freshness, "fresh");
  assert.equal(calls, 2);
});

test("asynchronous quote caches share fresh entries across service instances", async () => {
  const entries = new Map<string, QuoteCacheEntry>();
  const cache: QuoteCache = {
    async get(providerId: string, instrument: InstrumentIdentity) {
      return entries.get(JSON.stringify([providerId, instrument.exchange, instrument.symbol]));
    },
    async set(
      providerId: string,
      instrument: InstrumentIdentity,
      value: unknown,
      now: Date,
      ttlMs: number,
    ) {
      if (typeof value !== "object" || value === null) return false;
      entries.set(JSON.stringify([providerId, instrument.exchange, instrument.symbol]), {
        quote: value as QuoteCacheEntry["quote"],
        freshUntil: now.getTime() + ttlMs,
      });
      return true;
    },
  };
  let providerCalls = 0;
  const createProvider = () => provider(async () => {
    providerCalls += 1;
    return { success: true, value: quote("RELIANCE", "realtime", "shared-provider") };
  }, "shared-provider");

  const firstService = createService(createProvider(), { cache });
  const secondService = createService(createProvider(), { cache });

  await firstService.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  const cached = await secondService.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(cached.freshness, "fresh");
  assert.equal(providerCalls, 1);
});

test("quote cache failures do not prevent fetching and returning provider data", async () => {
  const cache: QuoteCache = {
    async get() {
      throw new Error("cache unavailable");
    },
    async set() {
      throw new Error("cache unavailable");
    },
  };
  let providerCalls = 0;
  const service = createService(provider(async () => {
    providerCalls += 1;
    return { success: true, value: quote() };
  }), { cache });

  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.freshness, "fresh");
  assert.equal(providerCalls, 1);
});

function modeProvider(
  verifiedModes: readonly DataMode[],
  fetch: (mode: DataMode) => Promise<MarketDataProviderResult<NormalizedQuote>>,
  providerId = "mock",
): MarketDataProvider {
  return {
    providerId,
    getVerifiedQuoteModes() {
      return { success: true, value: verifiedModes };
    },
    async fetchQuote() {
      return { success: false, error: "entitlement_unverified" };
    },
    fetchQuoteForMode: (_instrument, mode) => fetch(mode),
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
}

test("verified real-time mode is used without attempting delayed mode", async () => {
  const modes: DataMode[] = [];
  const service = createService(modeProvider(["realtime", "delayed"], async (mode) => {
    modes.push(mode);
    return { success: true, value: quote("RELIANCE", mode) };
  }));

  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.dataMode, "realtime");
  assert.deepEqual(modes, ["realtime"]);
});

test("verified delayed mode is used only after the preferred real-time attempt fails", async () => {
  const modes: DataMode[] = [];
  const service = createService(modeProvider(["realtime", "delayed"], async (mode) => {
    modes.push(mode);
    return mode === "realtime"
      ? { success: false, error: "provider_timeout" }
      : { success: true, value: quote("RELIANCE", "delayed") };
  }));

  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.dataMode, "delayed");
  assert.equal(result.providerId, "mock");
  assert.deepEqual(modes, ["realtime", "delayed"]);
});

test("unverified delayed mode is never requested as fallback", async () => {
  const modes: DataMode[] = [];
  const service = createService(modeProvider(["realtime"], async (mode) => {
    modes.push(mode);
    return { success: false, error: "provider_unavailable" };
  }));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("PROVIDER_UNAVAILABLE"));
  assert.deepEqual(modes, ["realtime"]);
});

test("quote fallback never requests historical candles or historical prices", async () => {
  let candleCalls = 0;
  const providerWithNoQuoteModes: MarketDataProvider = {
    getVerifiedQuoteModes() {
      return { success: true, value: ["realtime"] };
    },
    async fetchQuote() {
      return { success: false, error: "entitlement_unverified" };
    },
    async fetchQuoteForMode() {
      return { success: true, value: unavailableQuote() };
    },
    async fetchCandles() {
      candleCalls += 1;
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createService(providerWithNoQuoteModes);

  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.freshness, "unavailable");
  assert.equal(candleCalls, 0);
});

test("mode-aware provider cannot substitute a quote for another exchange or symbol", async () => {
  const service = createService(modeProvider(["realtime"], async () => ({
    success: true,
    value: { ...quote(), symbol: "OTHER" },
  })));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("MALFORMED_PROVIDER_RESPONSE"));
});

test("all eligible modes failing preserve the final typed provider error", async () => {
  const modes: DataMode[] = [];
  const service = createService(modeProvider(["realtime", "delayed"], async (mode) => {
    modes.push(mode);
    return { success: false, error: mode === "realtime" ? "provider_timeout" : "provider_rate_limited" };
  }));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("PROVIDER_RATE_LIMITED"));
  assert.deepEqual(modes, ["realtime", "delayed"]);
});

test("eligible modes returning no quote produce an explicit unavailable quote", async () => {
  const modes: DataMode[] = [];
  const service = createService(modeProvider(["realtime", "delayed"], async (mode) => {
    modes.push(mode);
    return { success: true, value: unavailableQuote(mode) };
  }));

  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.freshness, "unavailable");
  assert.deepEqual(modes, ["realtime", "delayed"]);
});

test("unverified entitlement does not invoke a mode or populate the quote cache", async () => {
  let availabilityCalls = 0;
  let quoteCalls = 0;
  const cache = new InMemoryQuoteCache();
  const providerImpl: MarketDataProvider = {
    getVerifiedQuoteModes() {
      availabilityCalls += 1;
      return { success: false, error: "entitlement_unverified" };
    },
    async fetchQuote() {
      return { success: false, error: "entitlement_unverified" };
    },
    async fetchQuoteForMode() {
      quoteCalls += 1;
      return { success: true, value: quote() };
    },
    async fetchCandles() {
      return { success: true, value: [CANDLE] };
    },
  };
  const service = createService(providerImpl, { cache });

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("ENTITLEMENT_UNVERIFIED"));
  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("ENTITLEMENT_UNVERIFIED"));

  assert.equal(availabilityCalls, 2);
  assert.equal(quoteCalls, 0);
  assert.equal(cache.size, 0);
});

test("provider failure returns only an eligible stale quote with its original timestamps and reason", async () => {
  let calls = 0;
  const clock = fixedClock();
  const providerImpl = provider(async () => {
    calls += 1;
    return calls === 1
      ? { success: true, value: quote("RELIANCE", "realtime", "mock", new Date(START.getTime() - 2_000), START) }
      : { success: false, error: "provider_timeout" };
  });
  const service = createMarketDataService(providerImpl, {
    clock: clock.now,
    cacheTtlMs: 1_000,
    maxStalenessMs: 30_000,
  });
  const initial = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  clock.advance(1_001);

  const stale = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(stale.freshness, "stale");
  assert.equal(stale.staleReason, "provider_timeout");
  assert.equal(stale.providerAt?.getTime(), initial.providerAt?.getTime());
  assert.equal(stale.fetchedAt.getTime(), initial.fetchedAt.getTime());
  assert.equal(calls, 2);
});

test("rate limiting never becomes a fake fresh success", async () => {
  const service = createService(provider(async () => ({
    success: false,
    error: "provider_rate_limited",
  })));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("PROVIDER_RATE_LIMITED"));
});

test("stale quotes beyond the maximum staleness window are rejected", async () => {
  let calls = 0;
  const clock = fixedClock();
  const service = createService(provider(async () => {
    calls += 1;
    return calls === 1
      ? { success: true, value: quote("RELIANCE", "realtime", "mock", new Date(START.getTime() - 1_000), START) }
      : { success: false, error: "provider_unavailable" };
  }), { clock: clock.now, cacheTtlMs: 500, maxStalenessMs: 2_000 });

  await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });
  clock.advance(2_001);

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("PROVIDER_UNAVAILABLE"));
  assert.equal(calls, 2);
});

test("provider failure without a stale cache returns the original typed error", async () => {
  const service = createService(provider(async () => ({
    success: false,
    error: "provider_unavailable",
  })));

  await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("PROVIDER_UNAVAILABLE"));
});

test("invalid provider timestamps and non-integer paise values are rejected", async () => {
  for (const invalid of [
    { ...quote(), providerAt: new Date(Number.NaN) },
    { ...quote(), lastTradedPricePaise: 250_025.5 },
  ]) {
    const service = createService(provider(async () => ({
      success: true,
      value: invalid as NormalizedQuote,
    })));
    await assert.rejects(service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" }), isServiceError("MALFORMED_PROVIDER_RESPONSE"));
  }
});

test("provider timestamp, not fetch time, determines quote freshness", async () => {
  const service = createService(provider(async () => ({
    success: true,
    value: quote(
      "RELIANCE",
      "realtime",
      "mock",
      new Date(START.getTime() - 10_000),
      START,
    ),
  })), { cacheTtlMs: 5_000, maxStalenessMs: 30_000 });

  const result = await service.fetchQuote({ exchange: "NSE", symbol: "RELIANCE" });

  assert.equal(result.freshness, "stale");
  assert.equal(result.providerAt?.getTime(), START.getTime() - 10_000);
  assert.equal(result.fetchedAt.getTime(), START.getTime());
});

test("invalid cache configuration fails closed during service construction", () => {
  assert.throws(
    () => createService(provider(async () => ({ success: true, value: quote() })), { cacheTtlMs: -1 }),
    /cache configuration is invalid/,
  );
});

test("quote cache rejects invalid data instead of retaining it", () => {
  const cache = new InMemoryQuoteCache({ maxSize: 1 });
  const accepted = cache.set("provider-a", { exchange: "NSE", symbol: "RELIANCE" }, {
    ...quote(), lastTradedPricePaise: -1,
  }, START, 45_000, 300_000);

  assert.equal(accepted, false);
  assert.equal(cache.size, 0);
});

function finnHubQuoteConfiguration(
  dataMode: DataMode,
  entitlement: FinnhubEntitlement,
): FinnhubQuoteConfiguration {
  return {
    providerTimestampUnit: "unix_seconds",
    dataMode,
    freshness: dataMode === "realtime" ? "fresh" : "stale",
    volumeUnit: "SHARES",
    entitlement,
  };
}

function verifiedFinnhubEntitlement(dataMode: DataMode): FinnhubEntitlement {
  return {
    status: "verified",
    sourceUrl: "https://docs.finnhub.io/docs/api/quote",
    verifiedAt: "2026-01-01T00:00:00Z",
    verifiedBy: "test-verifier",
    accountPlan: "test-plan",
    exchange: "NSE",
    capability: "quote",
    dataMode,
  };
}

function finnhubConfiguration(
  quoteFallback: FinnhubQuoteConfiguration,
): FinnhubAdapterConfiguration {
  return {
    baseUrl: "https://finnhub.io/api/v1",
    token: "test-token",
    mappings: [{
      providerId: "finnhub",
      exchange: "NSE",
      canonicalSymbol: "RELIANCE",
      providerInstrumentId: "RELIANCE.NS",
    }],
    quote: finnHubQuoteConfiguration("realtime", verifiedFinnhubEntitlement("realtime")),
    quoteFallback,
  };
}

test("Finnhub exposes only explicitly verified quote modes and normalizes delayed mode as delayed", async () => {
  let calls = 0;
  const configuration = finnhubConfiguration(
    finnHubQuoteConfiguration("delayed", verifiedFinnhubEntitlement("delayed")),
  );
  const adapter = createFinnhubAdapter(configuration, async () => {
    calls += 1;
    return new Response(JSON.stringify({
      c: "2500.25",
      o: "2490.00",
      h: "2510.50",
      l: "2485.10",
      pc: "2488.75",
      t: String(Math.floor(Date.now() / 1000)),
      v: "123456",
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  assert.deepEqual(adapter.getVerifiedQuoteModes({ exchange: "NSE", symbol: "RELIANCE" }), {
    success: true,
    value: ["realtime", "delayed"],
  });
  const result = await adapter.fetchQuoteForMode({ exchange: "NSE", symbol: "RELIANCE" }, "delayed");

  assert.equal(result.success, true);
  if (result.success) assert.equal(result.value.dataMode, "delayed");
  assert.equal(calls, 1);
});

test("Finnhub does not infer fallback entitlement from a configured API token", async () => {
  let calls = 0;
  const unverifiedFallback = finnHubQuoteConfiguration("delayed", {
    status: "unverified",
    reason: "finnhub_nse_bse_entitlement_not_verified",
  });
  const adapter = createFinnhubAdapter(
    finnhubConfiguration(unverifiedFallback),
    async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    },
  );

  assert.deepEqual(adapter.getVerifiedQuoteModes({ exchange: "NSE", symbol: "RELIANCE" }), {
    success: true,
    value: ["realtime"],
  });
  assert.deepEqual(
    await adapter.fetchQuoteForMode({ exchange: "NSE", symbol: "RELIANCE" }, "delayed"),
    { success: false, error: "entitlement_unverified" },
  );
  assert.equal(calls, 0);
});

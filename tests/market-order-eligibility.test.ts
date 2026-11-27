import assert from "node:assert/strict";
import test from "node:test";
import {
  createMarketOrderEligibilityService,
  DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS,
  getVerifiedMarketOrderEligibilityResult,
  type MarketOrderQuoteSource,
} from "../server/src/services/market-order-eligibility.service.ts";
import { MarketDataServiceError } from "../server/src/services/market-data.service.ts";
import type { NormalizedQuote } from "../server/src/domain/market-data/market-data.types.ts";
import { validateMarketOrderRequest } from "../server/src/domain/market-order-request.ts";
import type { ExchangeSessionCalendar, ExchangeSessionResolution } from "../server/src/domain/exchange-session.ts";

const NOW = new Date("2026-01-05T04:00:00.000Z");
const OPENS_AT = new Date("2026-01-05T03:45:00.000Z");
const CLOSES_AT = new Date("2026-01-05T10:00:00.000Z");
const REQUEST_RESULT = validateMarketOrderRequest({
  exchange: "NSE", symbol: "RELIANCE", side: "BUY", orderType: "MARKET", quantity: 5,
});
if (!REQUEST_RESULT.success) throw new Error("Test request fixture must be valid.");
const REQUEST = REQUEST_RESULT.request;

function quote(overrides: Record<string, unknown> = {}): NormalizedQuote {
  return {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "mock-provider",
    providerAt: new Date(NOW.getTime() - 1_000),
    fetchedAt: new Date(NOW),
    dataMode: "realtime",
    freshness: "fresh",
    lastTradedPricePaise: 250_025,
    openPaise: 249_000,
    highPaise: 251_050,
    lowPaise: 248_510,
    previousClosePaise: 248_875,
    volume: { value: 123_456, unit: "SHARES" },
    ...overrides,
  } as NormalizedQuote;
}

function regularSession(
  exchange: "NSE" | "BSE" = "NSE",
  tradingDate = "2026-01-05",
): ExchangeSessionResolution {
  return {
    status: "known",
    exchange,
    timeZone: "Asia/Kolkata",
    tradingDate,
    tradingDay: true,
    regularSession: { opensAt: OPENS_AT, closesAt: CLOSES_AT },
    currentSession: "regular_continuous",
  };
}

function source(fetch: MarketOrderQuoteSource["fetchQuote"]): MarketOrderQuoteSource {
  return { fetchQuote: fetch };
}

function calendar(
  resolve: ExchangeSessionCalendar["resolveSession"] = () => regularSession(),
): ExchangeSessionCalendar {
  return { resolveSession: resolve };
}

function service(
  fetch: MarketOrderQuoteSource["fetchQuote"] = async () => quote(),
  options: {
    clock?: () => Date;
    calendar?: ExchangeSessionCalendar;
    maxQuoteAgeMs?: number;
  } = {},
) {
  return createMarketOrderEligibilityService(source(fetch), {
    clock: options.clock ?? (() => new Date(NOW)),
    calendar: options.calendar ?? calendar(),
    ...(options.maxQuoteAgeMs === undefined ? {} : { maxQuoteAgeMs: options.maxQuoteAgeMs }),
  });
}

async function assertReason(
  eligibilityService: ReturnType<typeof service>,
  reason: string,
  request = REQUEST,
) {
  const result = await eligibilityService.evaluate(request);
  assert.equal(result.eligible, false);
  if (!result.eligible) assert.equal(result.reason, reason);
  return result;
}

test("eligible request carries a canonical fresh real-time quote reference", async () => {
  let received: unknown;
  const result = await service(async (instrument) => {
    received = instrument;
    return quote();
  }).evaluate(REQUEST);

  assert.equal(result.eligible, true);
  if (!result.eligible) return;
  assert.deepEqual(received, { exchange: "NSE", symbol: "RELIANCE" });
  assert.deepEqual(result.request, REQUEST);
  assert.deepEqual(result.quote, {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    lastTradedPricePaise: 250_025,
    providerId: "mock-provider",
    providerAt: new Date(NOW.getTime() - 1_000),
    fetchedAt: NOW,
    dataMode: "realtime",
    freshness: "fresh",
  });
  assert.equal("grossValuePaise" in result, false);
  assert.equal(Object.isFrozen(result), true);
  const verified = getVerifiedMarketOrderEligibilityResult(result);
  assert.ok(verified);
  if (!verified) return;
  verified.quote.providerAt.setTime(0);
  result.session.closesAt.setTime(0);
  assert.equal(getVerifiedMarketOrderEligibilityResult(result)?.quote.providerAt.getTime(), NOW.getTime() - 1_000);
  assert.equal(getVerifiedMarketOrderEligibilityResult(result, NOW)?.session.closesAt.getTime(), CLOSES_AT.getTime());
  assert.equal(getVerifiedMarketOrderEligibilityResult({ ...result }), undefined);
  assert.equal(getVerifiedMarketOrderEligibilityResult(result, CLOSES_AT), undefined);
});

test("unavailable, missing, malformed and stale quotes are rejected", async () => {
  const unavailable = {
    exchange: "NSE", symbol: "RELIANCE", currency: "INR", providerId: "mock-provider",
    providerAt: null, fetchedAt: NOW, dataMode: "realtime", freshness: "unavailable",
    lastTradedPricePaise: null, openPaise: null, highPaise: null, lowPaise: null,
    previousClosePaise: null, volume: null,
  } satisfies NormalizedQuote;
  await assertReason(service(async () => unavailable), "quote_unavailable");
  await assertReason(
    service(async () => { throw new MarketDataServiceError("QUOTE_UNAVAILABLE"); }),
    "quote_unavailable",
  );
  await assertReason(service(async () => undefined), "quote_invalid");
  await assertReason(service(async () => quote({ freshness: "stale" })), "quote_stale");
});

test("a fresh observation older than the execution age limit is rejected", async () => {
  const result = await assertReason(
    service(async () => quote({ providerAt: new Date(NOW.getTime() - DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS - 1) })),
    "quote_too_old",
  );
  assert.equal(result.eligible, false);
});

test("invalid provider/fetch timestamps and future observations fail closed", async () => {
  await assertReason(service(async () => quote({ providerAt: "invalid" })), "quote_timestamp_invalid");
  await assertReason(service(async () => quote({ fetchedAt: "invalid" })), "quote_timestamp_invalid");
  await assertReason(
    service(async () => quote({
      providerAt: new Date(NOW.getTime() - 500),
      fetchedAt: new Date(NOW.getTime() - 1_000),
    })),
    "quote_timestamp_invalid",
  );
  await assertReason(
    service(async () => quote({
      providerAt: new Date(NOW.getTime() + 1_000),
      fetchedAt: new Date(NOW.getTime() + 2_000),
    })),
    "quote_from_future",
  );
  await assertReason(
    service(async () => quote({ fetchedAt: new Date(NOW.getTime() + 1_000) })),
    "quote_timestamp_invalid",
  );
});

test("exchange and symbol mismatches are rejected without substituting instruments", async () => {
  await assertReason(service(async () => quote({ exchange: "BSE" })), "instrument_mismatch");
  await assertReason(service(async () => quote({ symbol: "TCS" })), "instrument_mismatch");
});

test("currency, LTP and provider provenance must satisfy the canonical quote contract", async () => {
  await assertReason(service(async () => quote({ currency: "USD" })), "currency_mismatch");
  await assertReason(service(async () => quote({ lastTradedPricePaise: 0 })), "quote_invalid");
  await assertReason(
    service(async () => quote({ lastTradedPricePaise: Number.MAX_SAFE_INTEGER + 1 })),
    "quote_invalid",
  );
  await assertReason(service(async () => quote({ providerId: "" })), "quote_invalid");
});

test("only explicitly real-time quote mode can qualify for execution", async () => {
  await assertReason(service(async () => quote({ dataMode: "delayed" })), "unsupported_data_mode");
  await assertReason(service(async () => quote({ dataMode: "historical" })), "unsupported_data_mode");
});

test("unverified entitlement and missing mappings map to safe typed rejections", async () => {
  const unverified = await assertReason(
    service(async () => { throw new MarketDataServiceError("ENTITLEMENT_UNVERIFIED"); }),
    "provider_entitlement_unverified",
  );
  assert.deepEqual(unverified, {
    eligible: false,
    reason: "provider_entitlement_unverified",
    marketDataErrorCode: "ENTITLEMENT_UNVERIFIED",
  });

  const missingMapping = await assertReason(
    service(async () => { throw new MarketDataServiceError("PROVIDER_MAPPING_NOT_FOUND"); }),
    "unsupported_instrument",
  );
  assert.equal(!missingMapping.eligible && missingMapping.marketDataErrorCode, "PROVIDER_MAPPING_NOT_FOUND");
});

test("provider exceptions never leak raw messages or sensitive details", async () => {
  const result = await assertReason(
    service(async () => { throw new Error("token=private-secret; raw Finnhub payload"); }),
    "provider_error",
  );
  assert.equal(JSON.stringify(result).includes("private-secret"), false);
  assert.equal(JSON.stringify(result).includes("Finnhub"), false);
});

test("a validated request is required and invalid requests do not access clock, calendar or quotes", async () => {
  let clockCalls = 0;
  let sessionCalls = 0;
  let quoteCalls = 0;
  const eligibilityService = service(async () => {
    quoteCalls += 1;
    return quote();
  }, {
    clock: () => { clockCalls += 1; return new Date(NOW); },
    calendar: calendar(() => { sessionCalls += 1; return regularSession(); }),
  });

  const result = await eligibilityService.evaluate({ ...REQUEST, quantity: 0 });
  assert.deepEqual(result, { eligible: false, reason: "invalid_order_request" });
  assert.deepEqual({ clockCalls, sessionCalls, quoteCalls }, { clockCalls: 0, sessionCalls: 0, quoteCalls: 0 });
});

test("market closed, non-trading and unknown sessions reject before provider access", async () => {
  for (const [resolution, expectedReason] of [
    [{ ...regularSession(), currentSession: "closed" }, "market_closed"],
    [{ ...regularSession(), tradingDay: false, closureReason: "holiday" }, "non_trading_day"],
    [{ status: "unknown" }, "session_unknown"],
  ] as const) {
    let quoteCalls = 0;
    await assertReason(
      service(async () => { quoteCalls += 1; return quote(); }, {
        calendar: calendar(() => resolution as ExchangeSessionResolution),
      }),
      expectedReason,
    );
    assert.equal(quoteCalls, 0);
  }
});

test("the default calendar fails closed and does not request provider data", async () => {
  let quoteCalls = 0;
  const result = await createMarketOrderEligibilityService(source(async () => {
    quoteCalls += 1;
    return quote();
  }), { clock: () => new Date(NOW) }).evaluate(REQUEST);

  assert.deepEqual(result, { eligible: false, reason: "session_unknown" });
  assert.equal(quoteCalls, 0);
});

test("session is rechecked after quote retrieval using the injected clock", async () => {
  let clockCalls = 0;
  let quoteCalls = 0;
  const result = await service(async () => {
    quoteCalls += 1;
    return quote();
  }, {
    clock: () => {
      clockCalls += 1;
      return clockCalls === 1 ? new Date(NOW) : new Date(CLOSES_AT);
    },
    calendar: calendar((_exchange, instant) => ({
      ...regularSession(),
      currentSession: instant.getTime() >= CLOSES_AT.getTime() ? "closed" : "regular_continuous",
    })),
  }).evaluate(REQUEST);

  assert.deepEqual(result, { eligible: false, reason: "market_closed" });
  assert.deepEqual({ clockCalls, quoteCalls }, { clockCalls: 2, quoteCalls: 1 });
});

test("execution session revalidation resolves the calendar again without refetching or replacing the quote", async () => {
  let calendarCalls = 0;
  let quoteCalls = 0;
  const eligibilityService = service(async () => {
    quoteCalls += 1;
    return quote();
  }, {
    calendar: calendar((exchange) => {
      calendarCalls += 1;
      return calendarCalls < 3
        ? regularSession(exchange)
        : { ...regularSession(exchange), currentSession: "closed" };
    }),
  });

  const initial = await eligibilityService.evaluate(REQUEST);
  assert.equal(initial.eligible, true);
  const refreshed = await eligibilityService.revalidateSession(initial);
  assert.deepEqual(refreshed, { eligible: false, reason: "market_closed" });
  assert.equal(calendarCalls, 3);
  assert.equal(quoteCalls, 1);
});

test("execution session revalidation fails closed for unknown or unavailable calendar data", async () => {
  for (const resolution of [
    { status: "unknown" },
    new Error("private calendar failure"),
  ]) {
    let calendarCalls = 0;
    const eligibilityService = service(async () => quote(), {
      calendar: calendar((exchange) => {
        calendarCalls += 1;
        if (calendarCalls === 3 && resolution instanceof Error) throw resolution;
        return calendarCalls === 3
          ? resolution as ExchangeSessionResolution
          : regularSession(exchange);
      }),
    });
    const initial = await eligibilityService.evaluate(REQUEST);
    assert.equal(initial.eligible, true);
    assert.deepEqual(await eligibilityService.revalidateSession(initial), {
      eligible: false,
      reason: "session_unknown",
    });
  }
});

test("execution session revalidation requires verified quote evidence and preserves quote freshness", async () => {
  const eligibilityService = service(async () => quote());
  const initial = await eligibilityService.evaluate(REQUEST);
  assert.equal(initial.eligible, true);
  if (!initial.eligible) return;
  assert.deepEqual(await eligibilityService.revalidateSession({ ...initial }), {
    eligible: false,
    reason: "session_unknown",
  });

  let clockCalls = 0;
  const agingService = service(async () => quote(), {
    clock: () => {
      clockCalls += 1;
      return new Date(clockCalls < 3 ? NOW : NOW.getTime() + DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS + 1);
    },
  });
  const freshAtEvaluation = await agingService.evaluate(REQUEST);
  assert.equal(freshAtEvaluation.eligible, true);
  assert.deepEqual(await agingService.revalidateSession(freshAtEvaluation), {
    eligible: false,
    reason: "quote_too_old",
  });
});

test("unknown clock state and calendar exceptions fail closed without leaking errors", async () => {
  await assertReason(service(async () => quote(), { clock: () => new Date(Number.NaN) }), "session_unknown");
  const result = await assertReason(
    service(async () => quote(), {
      calendar: calendar(() => { throw new Error("private calendar endpoint"); }),
    }),
    "session_unknown",
  );
  assert.equal(JSON.stringify(result).includes("private calendar"), false);
});

test("invalid eligibility configuration is rejected", () => {
  assert.throws(
    () => createMarketOrderEligibilityService(source(async () => quote()), {
      maxQuoteAgeMs: Number.MAX_SAFE_INTEGER + 1,
    }),
    /configuration is invalid/,
  );
});
import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateTotalCashPaise,
  createPortfolioLoader,
  fetchPortfolio,
  formatInrFromPaise,
  formatPortfolioDate,
  INITIAL_PORTFOLIO_LOAD_STATE,
  parsePortfolio,
  parsePortfolioPositions,
} from "../client/src/portfolio/portfolio-api.ts";

const validPayload = {
  availableCashPaise: 100_000_000,
  reservedCashPaise: 1_234_567,
  lastResetAt: null,
  createdAt: "2025-01-02T03:04:05.000Z",
  updatedAt: "2025-02-03T04:05:06.000Z",
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("successful portfolio loading uses the cookie session and validates the response", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const result = await fetchPortfolio(async (input, init) => {
    requestUrl = String(input);
    requestInit = init;
    return jsonResponse({ ...validPayload, _id: "internal-id", __v: 7, userId: "not-needed" });
  });

  assert.equal(requestUrl, "/api/portfolio");
  assert.equal(requestInit?.credentials, "include");
  assert.equal(requestInit?.cache, "no-store");
  assert.equal("userId" in (requestInit?.headers as Record<string, unknown>), false);
  assert.deepEqual(result, { status: "loaded", portfolio: validPayload });
});

test("paise formatting preserves exact cents and Indian INR grouping", () => {
  assert.equal(formatInrFromPaise(100_000_000), "\u20b910,00,000.00");
  assert.equal(formatInrFromPaise(1_234_567), "\u20b912,345.67");
  assert.equal(formatInrFromPaise(0), "\u20b90.00");
  assert.equal(formatInrFromPaise(1), "\u20b90.01");
  assert.equal(formatInrFromPaise(Number.MAX_SAFE_INTEGER), "\u20b99,00,71,99,25,47,409.91");
  assert.throws(() => formatInrFromPaise(Number.MAX_SAFE_INTEGER + 1), RangeError);
});

test("total cash adds integer paise and rejects unsafe overflow", () => {
  assert.equal(calculateTotalCashPaise({ availableCashPaise: 100_000_000, reservedCashPaise: 1_234_567 }), 101_234_567);
  assert.equal(calculateTotalCashPaise({ availableCashPaise: Number.MAX_SAFE_INTEGER - 1, reservedCashPaise: 1 }), Number.MAX_SAFE_INTEGER);
  assert.throws(() => calculateTotalCashPaise({ availableCashPaise: Number.MAX_SAFE_INTEGER, reservedCashPaise: 1 }), RangeError);
  assert.throws(() => calculateTotalCashPaise({ availableCashPaise: -1, reservedCashPaise: 1 }), RangeError);
  assert.throws(() => calculateTotalCashPaise({ availableCashPaise: 0.5, reservedCashPaise: 1 }), RangeError);
});

test("holdings validation preserves whole shares, reservations, and aggregate cost basis", () => {
  const positions = [{
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 5,
    reservedQuantity: 2,
    costBasisPaise: 123_456,
  }];
  assert.deepEqual(parsePortfolioPositions({ positions }), positions);
  assert.equal(parsePortfolioPositions({ positions: [{ ...positions[0], reservedQuantity: 6 }] }), null);
  assert.equal(parsePortfolioPositions({ positions: [{ ...positions[0], quantity: 1.5 }] }), null);
  assert.equal(parsePortfolioPositions({ positions: [{ ...positions[0], costBasisPaise: Number.MAX_SAFE_INTEGER + 1 }] }), null);
  assert.equal(parsePortfolioPositions({ positions: [{ ...positions[0], exchange: "BSE", symbol: " " }] }), null);
});

test("null last reset date displays Never reset", () => {
  assert.equal(formatPortfolioDate(null), "Never reset");
});

test("portfolio view starts in loading state", () => {
  assert.deepEqual(INITIAL_PORTFOLIO_LOAD_STATE, { status: "loading" });
});

test("401 is distinguished for session synchronization", async () => {
  assert.deepEqual(await fetchPortfolio(async () => jsonResponse({}, 401)), { status: "unauthenticated" });
});

test("503 is reported as temporary service unavailability", async () => {
  assert.deepEqual(await fetchPortfolio(async () => jsonResponse({}, 503)), { status: "unavailable" });
});

test("network failures return a retryable connection state", async () => {
  assert.deepEqual(await fetchPortfolio(async () => { throw new Error("network details"); }), { status: "network-error" });
});

test("missing cash fields are rejected instead of rendered as zero", () => {
  const { availableCashPaise: _availableCashPaise, ...missingAvailable } = validPayload;
  const { reservedCashPaise: _reservedCashPaise, ...missingReserved } = validPayload;
  assert.equal(parsePortfolio(missingAvailable), null);
  assert.equal(parsePortfolio(missingReserved), null);
});

test("negative, fractional, non-finite, and unsafe paise amounts are rejected", () => {
  const invalidAmounts = [
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
  ];
  for (const field of ["availableCashPaise", "reservedCashPaise"] as const) {
    for (const amount of invalidAmounts) {
      assert.equal(parsePortfolio({ ...validPayload, [field]: amount }), null, `${field} should reject ${String(amount)}`);
    }
  }
});

test("total cash overflow is rejected by the API data validator", () => {
  assert.equal(parsePortfolio({
    ...validPayload,
    availableCashPaise: Number.MAX_SAFE_INTEGER,
    reservedCashPaise: 1,
  }), null);
});

test("only canonical ISO-8601 UTC timestamps are accepted", () => {
  assert.deepEqual(parsePortfolio({
    ...validPayload,
    lastResetAt: "2025-02-28T23:59:59.123Z",
    createdAt: "2025-01-02T03:04:05.000Z",
    updatedAt: "2025-02-03T04:05:06.789Z",
  }), {
    ...validPayload,
    lastResetAt: "2025-02-28T23:59:59.123Z",
    updatedAt: "2025-02-03T04:05:06.789Z",
  });
  assert.equal(parsePortfolio({ ...validPayload, lastResetAt: null })?.lastResetAt, null);

  const invalidDates = [
    "1",
    "yesterday",
    "2025-02-30T03:04:05.000Z",
    "2025-01-02T25:04:05.000Z",
    "2025-01-02T03:60:05.000Z",
    "2025-01-02T03:04:05Z",
    "2025-01-02T03:04:05.000+00:00",
  ];
  for (const value of invalidDates) {
    assert.equal(parsePortfolio({ ...validPayload, createdAt: value }), null, `createdAt should reject ${value}`);
    assert.equal(parsePortfolio({ ...validPayload, updatedAt: value }), null, `updatedAt should reject ${value}`);
    assert.equal(parsePortfolio({ ...validPayload, lastResetAt: value }), null, `lastResetAt should reject ${value}`);
  }
});

test("missing date fields and invalid date values are rejected", async () => {
  assert.deepEqual(await fetchPortfolio(async () => jsonResponse({})), { status: "invalid-response" });
  const { createdAt: _createdAt, ...missingCreatedAt } = validPayload;
  const { updatedAt: _updatedAt, ...missingUpdatedAt } = validPayload;
  const { lastResetAt: _lastResetAt, ...missingLastResetAt } = validPayload;
  assert.equal(parsePortfolio(missingCreatedAt), null);
  assert.equal(parsePortfolio(missingUpdatedAt), null);
  assert.equal(parsePortfolio(missingLastResetAt), null);
  assert.equal(parsePortfolio({ ...validPayload, createdAt: null }), null);
  assert.equal(formatPortfolioDate("1"), "Unavailable");
});

test("portfolio loader deduplicates requests for the same session", async () => {
  let calls = 0;
  let completeRequest!: (response: Response) => void;
  const loader = createPortfolioLoader(() => {
    calls += 1;
    return new Promise((resolve) => { completeRequest = resolve; });
  });

  const first = loader.load("session-one");
  const duplicate = loader.load("session-one");
  assert.strictEqual(first, duplicate);
  assert.equal(calls, 1);

  completeRequest(jsonResponse(validPayload));
  assert.deepEqual(await first, { status: "loaded", portfolio: validPayload });
});

test("failed portfolio loads can be retried", async () => {
  let calls = 0;
  const loader = createPortfolioLoader(async () => {
    calls += 1;
    return calls === 1 ? jsonResponse({}, 503) : jsonResponse(validPayload);
  });

  assert.deepEqual(await loader.load("session-retry"), { status: "unavailable" });
  assert.deepEqual(await loader.load("session-retry"), { status: "loaded", portfolio: validPayload });
  assert.equal(calls, 2);
});

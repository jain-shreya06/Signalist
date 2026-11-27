import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../server/src/app.ts";
import type { BuyExecutionResult } from "../server/src/services/buy-execution.service.ts";
import type { SellExecutionResult } from "../server/src/services/sell-execution.service.ts";
import type { OrderExecutionInput } from "../server/src/routes/order.route.ts";

const BUY_REQUEST = {
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "MARKET",
  quantity: 2,
};
const SELL_REQUEST = { ...BUY_REQUEST, exchange: "BSE", side: "SELL" };
const IDEMPOTENCY_KEY = "task10i-request-0001";

const BUY_FILLED: BuyExecutionResult = {
  kind: "filled",
  replayed: false,
  idempotencyOutcome: "completed",
  orderId: "64b000000000000000000001",
  tradeId: "64b000000000000000000002",
  status: "FILLED",
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  quantity: 2,
  executionPricePaise: 250_000,
  grossValuePaise: 500_000,
  currency: "INR",
  providerId: "provider-private-detail",
  providerAt: new Date("2026-03-02T04:00:00.000Z"),
  quoteFetchedAt: new Date("2026-03-02T04:00:01.000Z"),
  dataMode: "realtime",
  executedAt: new Date("2026-03-02T04:00:02.000Z"),
  availableCashPaise: 99_500_000,
  position: {
    quantity: 2,
    costBasisPaise: 500_000,
    averageCostPerShare: { numeratorPaise: 500_000, denominatorShares: 2 },
  },
};

const SELL_FILLED: SellExecutionResult = {
  kind: "filled",
  replayed: false,
  idempotencyOutcome: "completed",
  orderId: "64b000000000000000000003",
  tradeId: "64b000000000000000000004",
  status: "FILLED",
  exchange: "BSE",
  symbol: "RELIANCE",
  side: "SELL",
  quantity: 2,
  executionPricePaise: 251_000,
  grossValuePaise: 502_000,
  currency: "INR",
  providerId: "provider-private-detail",
  providerAt: new Date("2026-03-02T04:00:00.000Z"),
  quoteFetchedAt: new Date("2026-03-02T04:00:01.000Z"),
  dataMode: "realtime",
  executedAt: new Date("2026-03-02T04:00:02.000Z"),
  availableCashPaise: 100_002_000,
  position: null,
};

function createTestApp() {
  let session: { user: { id: string } } | null = { user: { id: "authenticated-user" } };
  let sessionError = false;
  let buyResult: BuyExecutionResult = BUY_FILLED;
  let sellResult: SellExecutionResult = SELL_FILLED;
  const calls: {
    buy: OrderExecutionInput[];
    sell: OrderExecutionInput[];
  } = { buy: [], sell: [] };
  const app = createApp({
    getOrderSession: async () => {
      if (sessionError) throw new Error("private authentication details");
      return session;
    },
    buyExecutionService: {
      async execute(input) {
        calls.buy.push(input);
        return buyResult;
      },
    },
    sellExecutionService: {
      async execute(input) {
        calls.sell.push(input);
        return sellResult;
      },
    },
  });
  return {
    app,
    calls,
    setSession(value: typeof session) { session = value; },
    setSessionError(value: boolean) { sessionError = value; },
    setBuyResult(value: BuyExecutionResult) { buyResult = value; },
    setSellResult(value: SellExecutionResult) { sellResult = value; },
  };
}

async function withServer(app: ReturnType<typeof createApp>, run: (baseUrl: string) => Promise<void>) {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function postOrder(
  baseUrl: string,
  endpoint: "buy" | "sell",
  body: unknown,
  idempotencyKey: string | null = IDEMPOTENCY_KEY,
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (idempotencyKey !== null) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetch(`${baseUrl}/api/orders/${endpoint}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as Record<string, unknown> };
}

test("authenticated BUY route dispatches only canonical request and returns safe fill data", async () => {
  const context = createTestApp();
  await withServer(context.app, async (baseUrl) => {
    const { response, body } = await postOrder(baseUrl, "buy", {
      ...BUY_REQUEST,
      exchange: "nse",
      symbol: " reliance ",
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.deepEqual(context.calls.buy, [{
      authenticatedUserId: "authenticated-user",
      idempotencyKey: IDEMPOTENCY_KEY,
      request: BUY_REQUEST,
    }]);
    assert.deepEqual(body, {
      status: "completed",
      replayed: false,
      order: {
        id: BUY_FILLED.orderId,
        status: "FILLED",
        exchange: "NSE",
        symbol: "RELIANCE",
        side: "BUY",
        orderType: "MARKET",
        quantity: 2,
      },
      execution: {
        tradeId: BUY_FILLED.tradeId,
        pricePaise: 250_000,
        grossValuePaise: 500_000,
        currency: "INR",
        executedAt: BUY_FILLED.executedAt.toISOString(),
      },
      portfolio: { availableCashPaise: 99_500_000 },
      position: { quantity: 2, costBasisPaise: 500_000 },
    });
    assert.doesNotMatch(JSON.stringify(body), /provider-private-detail|providerAt|quoteFetchedAt/);
  });
  assert.equal(context.calls.sell.length, 0);
});

test("authenticated SELL route calls only SELL execution and returns full-exit summary", async () => {
  const context = createTestApp();
  await withServer(context.app, async (baseUrl) => {
    const { response, body } = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(response.status, 201);
    assert.equal(context.calls.buy.length, 0);
    assert.deepEqual(context.calls.sell[0], {
      authenticatedUserId: "authenticated-user",
      idempotencyKey: IDEMPOTENCY_KEY,
      request: SELL_REQUEST,
    });
    assert.deepEqual(body.position, null);
    assert.equal((body.order as Record<string, unknown>).side, "SELL");
    assert.equal((body.execution as Record<string, unknown>).grossValuePaise, 502_000);
  });
});

test("both order endpoints reject unauthenticated requests before execution", async () => {
  const context = createTestApp();
  context.setSession(null);
  await withServer(context.app, async (baseUrl) => {
    for (const [endpoint, body] of [["buy", BUY_REQUEST], ["sell", SELL_REQUEST]] as const) {
      const { response, body: responseBody } = await postOrder(baseUrl, endpoint, body);
      assert.equal(response.status, 401);
      assert.deepEqual(responseBody, { error: "unauthorized" });
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  });
  assert.deepEqual(context.calls, { buy: [], sell: [] });
});

test("strict request and idempotency validation reject before service invocation", async () => {
  const context = createTestApp();
  await withServer(context.app, async (baseUrl) => {
    const cases = [
      { endpoint: "buy" as const, body: { ...BUY_REQUEST, userId: "attacker" }, key: IDEMPOTENCY_KEY, status: 400, error: "unexpected_request_field" },
      { endpoint: "buy" as const, body: { ...BUY_REQUEST, portfolioId: "attacker" }, key: IDEMPOTENCY_KEY, status: 400, error: "unexpected_request_field" },
      { endpoint: "buy" as const, body: SELL_REQUEST, key: IDEMPOTENCY_KEY, status: 400, error: "wrong_order_side" },
      { endpoint: "sell" as const, body: BUY_REQUEST, key: IDEMPOTENCY_KEY, status: 400, error: "wrong_order_side" },
      { endpoint: "buy" as const, body: { ...BUY_REQUEST, pricePaise: 10 }, key: IDEMPOTENCY_KEY, status: 400, error: "unexpected_request_field" },
      { endpoint: "buy" as const, body: { ...BUY_REQUEST, quantity: 0 }, key: IDEMPOTENCY_KEY, status: 400, error: "invalid_order_request" },
      { endpoint: "buy" as const, body: BUY_REQUEST, key: null, status: 400, error: "missing_idempotency_key" },
      { endpoint: "buy" as const, body: BUY_REQUEST, key: "short", status: 400, error: "invalid_idempotency_key" },
    ];
    for (const item of cases) {
      const { response, body } = await postOrder(baseUrl, item.endpoint, item.body, item.key);
      assert.equal(response.status, item.status);
      assert.equal(body.error, item.error);
    }
  });
  assert.deepEqual(context.calls, { buy: [], sell: [] });
});

test("idempotency replay, conflict, in-progress, and buying-power rejection map consistently", async () => {
  const context = createTestApp();
  await withServer(context.app, async (baseUrl) => {
    context.setBuyResult({
      kind: "replayed", replayed: true, idempotencyOutcome: "completed_replay",
      resultReference: BUY_FILLED.orderId, status: "FILLED",
    });
    const replay = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(replay.response.status, 200);
    assert.deepEqual(replay.body, {
      status: "completed", replayed: true, resultReference: BUY_FILLED.orderId, orderStatus: "FILLED",
    });

    context.setBuyResult({ kind: "idempotency_conflict" });
    const conflict = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(conflict.response.status, 409);
    assert.equal(conflict.body.error, "idempotency_conflict");

    context.setBuyResult({ kind: "in_progress" });
    const inProgress = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(inProgress.response.status, 202);
    assert.deepEqual(inProgress.body, { status: "in_progress", error: "request_in_progress" });

    context.setBuyResult({
      kind: "rejected", replayed: false, idempotencyOutcome: "rejected",
      rejectionCode: "insufficient_virtual_cash",
    });
    const insufficientCash = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(insufficientCash.response.status, 422);
    assert.deepEqual(insufficientCash.body, {
      status: "rejected", replayed: false, error: "insufficient_buying_power",
    });

    context.setBuyResult({
      kind: "rejected", replayed: true, idempotencyOutcome: "rejected_replay",
      rejectionCode: "insufficient_virtual_cash",
    });
    const rejectionReplay = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(rejectionReplay.response.status, 422);
    assert.deepEqual(rejectionReplay.body, {
      status: "rejected", replayed: true, error: "insufficient_buying_power",
    });
  });
});

test("SELL shares, quote/session, transaction, and unknown-commit outcomes are mapped safely", async () => {
  const context = createTestApp();
  await withServer(context.app, async (baseUrl) => {
    context.setSellResult({
      kind: "rejected", replayed: false, idempotencyOutcome: "rejected",
      rejectionCode: "insufficient_position_quantity",
    });
    const insufficientShares = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(insufficientShares.response.status, 422);
    assert.equal(insufficientShares.body.error, "insufficient_available_shares");

    context.setSellResult({
      kind: "rejected", replayed: false, idempotencyOutcome: "rejected",
      rejectionCode: "market_closed", eligibilityReason: "market_closed",
    });
    const closed = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(closed.response.status, 422);
    assert.equal(closed.body.error, "market_closed");

    context.setSellResult({
      kind: "rejected", replayed: false, idempotencyOutcome: "rejected",
      rejectionCode: "quote_too_old", eligibilityReason: "quote_too_old",
    });
    const staleQuote = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(staleQuote.response.status, 422);
    assert.equal(staleQuote.body.error, "quote_not_eligible");

    context.setSellResult({
      kind: "rejected", replayed: false, idempotencyOutcome: "rejected",
      rejectionCode: "session_unknown", eligibilityReason: "session_unknown",
    });
    const unknownSession = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(unknownSession.response.status, 503);
    assert.equal(unknownSession.body.error, "session_unknown");

    context.setSellResult({
      kind: "rejected", replayed: false, idempotencyOutcome: "rejected",
      rejectionCode: "provider_entitlement_unverified", eligibilityReason: "provider_entitlement_unverified",
    });
    const unverifiedEntitlement = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(unverifiedEntitlement.response.status, 503);
    assert.equal(unverifiedEntitlement.body.error, "market_data_entitlement_unverified");

    context.setSellResult({ kind: "transaction_unsupported" });
    const unsupported = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(unsupported.response.status, 503);
    assert.equal(unsupported.body.error, "transaction_unsupported");

    context.setSellResult({ kind: "transaction_unavailable" });
    const unavailable = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(unavailable.response.status, 503);
    assert.equal(unavailable.body.error, "transaction_unavailable");

    context.setSellResult({ kind: "transaction_commit_unknown" });
    const unknown = await postOrder(baseUrl, "sell", SELL_REQUEST);
    assert.equal(unknown.response.status, 503);
    assert.deepEqual(unknown.body, { status: "unknown", error: "execution_outcome_unknown" });
  });
});

test("auth failures and unexpected execution errors do not disclose internal messages", async () => {
  const context = createTestApp();
  context.setSessionError(true);
  await withServer(context.app, async (baseUrl) => {
    const authFailure = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(authFailure.response.status, 503);
    assert.deepEqual(authFailure.body, { error: "authentication_unavailable" });
    assert.equal(context.calls.buy.length, 0);
  });

  const executionFailureApp = createApp({
    getOrderSession: async () => ({ user: { id: "authenticated-user" } }),
    buyExecutionService: {
      async execute() { throw new Error("private database uri and stack"); },
    },
    sellExecutionService: { async execute() { return SELL_FILLED; } },
  });
  await withServer(executionFailureApp, async (baseUrl) => {
    const failure = await postOrder(baseUrl, "buy", BUY_REQUEST);
    assert.equal(failure.response.status, 500);
    assert.deepEqual(failure.body, { status: "unavailable", error: "internal_error" });
    assert.doesNotMatch(JSON.stringify(failure.body), /private database uri|stack/);
  });
});

test("malformed JSON receives a safe API error after body parsing", async () => {
  const context = createTestApp();
  await withServer(context.app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders/buy`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: "{not-json",
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_json" });
  });
  assert.equal(context.calls.buy.length, 0);
});

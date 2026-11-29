import assert from "node:assert/strict";
import test from "node:test";
import { Types } from "mongoose";
import { createApp } from "../server/src/app.ts";
import type { OrderDocument } from "../server/src/models/order.model.ts";
import type { LimitOrderService } from "../server/src/services/limit-order.service.ts";

const ORDER_ID = "64b000000000000000000099";
const IDEMPOTENCY_KEY = "limit-order-route-key-01";
const BRACKET_ID = "64b000000000000000000090";
const REQUEST = {
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "LIMIT",
  quantity: 2,
  limitPricePaise: 25_000,
};

function makeOrder(status: "PENDING" | "CANCELLED" = "PENDING"): OrderDocument {
  const at = new Date("2026-11-27T12:00:00.000Z");
  return {
    _id: new Types.ObjectId(ORDER_ID),
    userId: "authenticated-user",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 2,
    filledQuantity: 0,
    limitPricePaise: 25_000,
    status,
    createdAt: at,
    updatedAt: at,
  } as unknown as OrderDocument;
}

function makeStopLossOrder(): OrderDocument {
  return {
    ...makeOrder(),
    side: "SELL",
    orderType: "STOP_LOSS",
    limitPricePaise: undefined,
    stopPricePaise: 24_500,
  } as unknown as OrderDocument;
}

function makeBracket() {
  const entryOrder = {
    ...makeOrder(),
    bracketId: new Types.ObjectId(BRACKET_ID),
    bracketRole: "ENTRY",
    bracketTakeProfitOrderId: new Types.ObjectId("64b000000000000000000098"),
    bracketStopLossOrderId: new Types.ObjectId("64b000000000000000000097"),
  } as OrderDocument;
  const takeProfitOrder = {
    ...makeOrder(),
    _id: new Types.ObjectId("64b000000000000000000098"),
    side: "SELL",
    limitPricePaise: 27_000,
    bracketId: new Types.ObjectId(BRACKET_ID),
    bracketRole: "TAKE_PROFIT",
    bracketParentOrderId: entryOrder._id,
    bracketOcoPeerOrderId: new Types.ObjectId("64b000000000000000000097"),
    bracketActive: false,
  } as OrderDocument;
  const stopLossOrder = {
    ...makeStopLossOrder(),
    _id: new Types.ObjectId("64b000000000000000000097"),
    bracketId: new Types.ObjectId(BRACKET_ID),
    bracketRole: "STOP_LOSS",
    bracketParentOrderId: entryOrder._id,
    bracketOcoPeerOrderId: takeProfitOrder._id,
    bracketActive: false,
  } as OrderDocument;
  return { bracketId: BRACKET_ID, entryOrder, takeProfitOrder, stopLossOrder };
}

function createRouteFixture() {
  let session: { user: { id: string } } | null = { user: { id: "authenticated-user" } };
  let cancelSucceeds = false;
  let includeStopLoss = false;
  const calls: { create: unknown[]; createStopLoss: unknown[]; createBracket: unknown[]; list: unknown[]; get: unknown[]; getBracket: unknown[]; cancel: unknown[]; monitoring: unknown[] } = {
    create: [], createStopLoss: [], createBracket: [], list: [], get: [], getBracket: [], cancel: [], monitoring: [],
  };
  const limitOrderService: LimitOrderService = {
    async create(input) {
      calls.create.push(input);
      return { kind: "created", order: makeOrder() };
    },
    async createStopLoss(input) {
      calls.createStopLoss.push(input);
      return { kind: "created", order: makeStopLossOrder() };
    },
    async createBracket(input) {
      calls.createBracket.push(input);
      return { kind: "bracket_created", bracket: makeBracket() };
    },
    async list(userId) {
      calls.list.push(userId);
      return { kind: "listed", orders: includeStopLoss ? [makeStopLossOrder()] : [makeOrder()] };
    },
    async get(userId, orderId) {
      calls.get.push({ userId, orderId });
      return includeStopLoss ? { kind: "found", order: makeStopLossOrder() } : { kind: "not_found" };
    },
    async getBracket(userId, bracketId) {
      calls.getBracket.push({ userId, bracketId });
      return bracketId === BRACKET_ID ? { kind: "bracket_found", bracket: makeBracket() } : { kind: "not_found" };
    },
    async cancel(userId, orderId) {
      calls.cancel.push({ userId, orderId });
      return cancelSucceeds
        ? { kind: "cancelled", order: includeStopLoss ? { ...makeStopLossOrder(), status: "CANCELLED" } as OrderDocument : makeOrder("CANCELLED") }
        : { kind: "not_found" };
    },
    async refreshExpiredOrders() {
      return { kind: "processed" };
    },
  };
  const app = createApp({
    getOrderSession: async () => session,
    limitOrderService,
    getConditionalOrderMonitoringStatus: async (instrument) => {
      calls.monitoring.push(instrument);
      return "not_currently_subscribed";
    },
  });
  return {
    app,
    calls,
    setSession(value: typeof session) { session = value; },
    setCancelSucceeds(value: boolean) { cancelSucceeds = value; },
    setIncludeStopLoss(value: boolean) { includeStopLoss = value; },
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
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("limit-order API authenticates with Better Auth session and rejects forged owner fields", async () => {
  const fixture = createRouteFixture();
  await withServer(fixture.app, async (baseUrl) => {
    fixture.setSession(null);
    const unauthenticated = await fetch(`${baseUrl}/api/orders/limit`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify(REQUEST),
    });
    assert.equal(unauthenticated.status, 401);
    assert.deepEqual(await unauthenticated.json(), { error: "unauthorized" });
    fixture.setSession({ user: { id: "authenticated-user" } });
    const forged = await fetch(`${baseUrl}/api/orders/limit`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify({ ...REQUEST, userId: "victim-user" }),
    });
    assert.equal(forged.status, 400);
    assert.equal(fixture.calls.create.length, 0);
  });
});

test("bracket API authenticates, rejects client ownership, and returns linked inactive children", async () => {
  const fixture = createRouteFixture();
  const request = {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "BRACKET",
    quantity: 2,
    entryLimitPricePaise: 25_000,
    takeProfitPricePaise: 27_000,
    stopPricePaise: 23_000,
  };
  await withServer(fixture.app, async (baseUrl) => {
    fixture.setSession(null);
    const unauthenticated = await fetch(`${baseUrl}/api/orders/brackets`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify(request),
    });
    assert.equal(unauthenticated.status, 401);
    fixture.setSession({ user: { id: "authenticated-user" } });
    const forged = await fetch(`${baseUrl}/api/orders/brackets`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify({ ...request, userId: "victim-user" }),
    });
    assert.equal(forged.status, 400);
    assert.equal(fixture.calls.createBracket.length, 0);

    const response = await fetch(`${baseUrl}/api/orders/brackets`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 201);
    const body = await response.json() as { bracket: { id: string; entryOrder: Record<string, unknown>; takeProfitOrder: Record<string, unknown>; stopLossOrder: Record<string, unknown> }; message: string };
    assert.equal(body.bracket.id, BRACKET_ID);
    assert.equal(body.bracket.entryOrder.bracketTakeProfitOrderId, "64b000000000000000000098");
    assert.equal(body.bracket.takeProfitOrder.bracketActive, false);
    assert.equal(body.bracket.stopLossOrder.bracketActive, false);
    assert.match(body.message, /inactive until an actual parent fill/i);
    assert.equal("userId" in body.bracket.entryOrder, false);
    assert.equal(fixture.calls.createBracket.length, 1);

    const fetched = await fetch(`${baseUrl}/api/orders/brackets/${BRACKET_ID}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fixture.calls.getBracket, [{ userId: "authenticated-user", bracketId: BRACKET_ID }]);
  });
});

test("bracket API rejects unsupported SELL-entry brackets explicitly", async () => {
  const fixture = createRouteFixture();
  await withServer(fixture.app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders/brackets`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify({
        exchange: "NSE", symbol: "RELIANCE", side: "SELL", orderType: "BRACKET", quantity: 1,
        entryLimitPricePaise: 25_000, takeProfitPricePaise: 27_000, stopPricePaise: 23_000,
      }),
    });
    assert.equal(response.status, 422);
    assert.equal((await response.json() as { error: string }).error, "unsupported_bracket_entry_side");
    assert.equal(fixture.calls.createBracket.length, 0);
  });
});

test("limit-order create and list return sanitized data scoped to authenticated identity", async () => {
  const fixture = createRouteFixture();
  await withServer(fixture.app, async (baseUrl) => {
    const created = await fetch(`${baseUrl}/api/orders/limit`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify(REQUEST),
    });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("cache-control"), "no-store");
    assert.deepEqual(fixture.calls.create, [{
      userId: "authenticated-user",
      idempotencyKey: IDEMPOTENCY_KEY,
      request: { ...REQUEST, exchange: "NSE", symbol: "RELIANCE" },
    }]);
    const createdBody = await created.json() as { order: Record<string, unknown> };
    assert.equal(createdBody.order.id, ORDER_ID);
    assert.equal(createdBody.order.limitPricePaise, 25_000);
    assert.equal("userId" in createdBody.order, false);

    const listed = await fetch(`${baseUrl}/api/orders`);
    assert.equal(listed.status, 200);
    assert.deepEqual(fixture.calls.list, ["authenticated-user"]);
    const listedOrders = (await listed.json() as { orders: Array<Record<string, unknown>> }).orders;
    assert.equal(listedOrders.length, 1);
    assert.equal(listedOrders[0]?.conditionalMonitoringStatus, "not_currently_subscribed");
    assert.deepEqual(fixture.calls.monitoring, [{ exchange: "NSE", symbol: "RELIANCE" }]);
  });
});

test("limit-order retrieval and cancellation are owner-scoped and do not reveal foreign orders", async () => {
  const fixture = createRouteFixture();
  await withServer(fixture.app, async (baseUrl) => {
    const getResponse = await fetch(`${baseUrl}/api/orders/${ORDER_ID}`);
    assert.equal(getResponse.status, 404);
    assert.deepEqual(await getResponse.json(), { error: "order_not_found" });
    const cancelResponse = await fetch(`${baseUrl}/api/orders/${ORDER_ID}`, { method: "DELETE" });
    assert.equal(cancelResponse.status, 404);
    assert.deepEqual(await cancelResponse.json(), { error: "order_not_found" });
    assert.deepEqual(fixture.calls.get, [{ userId: "authenticated-user", orderId: ORDER_ID }]);
    assert.deepEqual(fixture.calls.cancel, [{ userId: "authenticated-user", orderId: ORDER_ID }]);
  });
});

test("limit-order cancellation returns the cancelled order without exposing internal fields", async () => {
  const fixture = createRouteFixture();
  fixture.setCancelSucceeds(true);
  await withServer(fixture.app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders/${ORDER_ID}`, { method: "DELETE" });
    assert.equal(response.status, 200);
    const body = await response.json() as { status: string; order: Record<string, unknown> };
    assert.equal(body.status, "CANCELLED");
    assert.equal(body.order.status, "CANCELLED");
    assert.equal("userId" in body.order, false);
    assert.equal("idempotencyRecordId" in body.order, false);
  });
});

test("stop-loss API creates authenticated SELL orders and explains pending trigger semantics", async () => {
  const fixture = createRouteFixture();
  const request = {
    exchange: "bSe",
    symbol: " reliance ",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 24_500,
    expiresAt: "2026-11-28T12:00:00.000Z",
  };
  await withServer(fixture.app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders/stop-loss`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(fixture.calls.createStopLoss, [{
      userId: "authenticated-user",
      idempotencyKey: IDEMPOTENCY_KEY,
      request: { ...request, exchange: "BSE", symbol: "RELIANCE", expiresAt: new Date(request.expiresAt) },
    }]);
    const body = await response.json() as { order: Record<string, unknown>; message?: string };
    assert.equal(body.order.orderType, "STOP_LOSS");
    assert.equal(body.order.status, "PENDING");
    assert.equal(body.order.stopPricePaise, 24_500);
    assert.match(body.message ?? "", /trigger threshold/i);
    assert.match(body.message ?? "", /not active/i);
    assert.equal("userId" in body.order, false);
  });
});

test("stop-loss API rejects BUY with the unbounded-exposure explanation", async () => {
  const fixture = createRouteFixture();
  await withServer(fixture.app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders/stop-loss`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify({
        exchange: "NSE", symbol: "RELIANCE", side: "BUY", orderType: "STOP_LOSS",
        quantity: 2, stopPricePaise: 24_500,
      }),
    });
    assert.equal(response.status, 422);
    const body = await response.json() as { error: string; message: string };
    assert.equal(body.error, "unsupported_stop_loss_side");
    assert.match(body.message, /maximum execution price/i);
    assert.equal(fixture.calls.createStopLoss.length, 0);
  });
});

test("stop-loss API rejects unauthenticated and forged-owner creation", async () => {
  const fixture = createRouteFixture();
  const request = {
    exchange: "NSE", symbol: "RELIANCE", side: "SELL", orderType: "STOP_LOSS",
    quantity: 2, stopPricePaise: 24_500,
  };
  await withServer(fixture.app, async (baseUrl) => {
    fixture.setSession(null);
    const unauthenticated = await fetch(`${baseUrl}/api/orders/stop-loss`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify(request),
    });
    assert.equal(unauthenticated.status, 401);
    fixture.setSession({ user: { id: "authenticated-user" } });
    const forged = await fetch(`${baseUrl}/api/orders/stop-loss`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": IDEMPOTENCY_KEY },
      body: JSON.stringify({ ...request, userId: "victim-user" }),
    });
    assert.equal(forged.status, 400);
    assert.equal(fixture.calls.createStopLoss.length, 0);
  });
});

test("shared order listing, retrieval, and cancellation include stop-loss orders", async () => {
  const fixture = createRouteFixture();
  fixture.setIncludeStopLoss(true);
  fixture.setCancelSucceeds(true);
  await withServer(fixture.app, async (baseUrl) => {
    const listedResponse = await fetch(`${baseUrl}/api/orders`);
    assert.equal(listedResponse.status, 200);
    const listed = await listedResponse.json() as { orders: Array<Record<string, unknown>> };
    assert.equal(listed.orders[0]?.orderType, "STOP_LOSS");
    assert.equal(listed.orders[0]?.stopPricePaise, 24_500);

    const retrievedResponse = await fetch(`${baseUrl}/api/orders/${ORDER_ID}`);
    assert.equal(retrievedResponse.status, 200);
    const retrieved = await retrievedResponse.json() as { order: Record<string, unknown> };
    assert.equal(retrieved.order.orderType, "STOP_LOSS");
    assert.equal(retrieved.order.status, "PENDING");

    const cancelledResponse = await fetch(`${baseUrl}/api/orders/${ORDER_ID}`, { method: "DELETE" });
    assert.equal(cancelledResponse.status, 200);
    const cancelled = await cancelledResponse.json() as { order: Record<string, unknown> };
    assert.equal(cancelled.order.orderType, "STOP_LOSS");
    assert.equal(cancelled.order.status, "CANCELLED");
  });
});
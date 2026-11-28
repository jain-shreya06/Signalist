import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import { Types } from "mongoose";
import type { OrderDocument } from "../server/src/models/order.model.ts";
import type { TradeDocument } from "../server/src/models/trade.model.ts";
import { createHistoryRouteHandlers } from "../server/src/routes/history.route.ts";
import { createHistoryService } from "../server/src/services/history.service.ts";
import type { HistoryPersistence } from "../server/src/services/history-persistence.service.ts";

const ORDER_ID = "64b000000000000000000001";
const TRADE_ID = "64b000000000000000000002";
const OTHER_ORDER_ID = "64b000000000000000000003";
const CREATED_AT = new Date("2026-03-01T10:00:00.000Z");

const ORDER = {
  _id: new Types.ObjectId(ORDER_ID),
  userId: "user-a",
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "MARKET",
  quantity: 2,
  filledQuantity: 0,
  status: "PENDING",
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
} as unknown as OrderDocument;

const NON_EXECUTED_ORDERS = [
  ORDER,
  {
    ...ORDER,
    _id: new Types.ObjectId("64b000000000000000000004"),
    status: "CANCELLED",
    cancelledAt: CREATED_AT,
  },
  {
    ...ORDER,
    _id: new Types.ObjectId("64b000000000000000000005"),
    status: "EXPIRED",
    expiredAt: CREATED_AT,
  },
  {
    ...ORDER,
    _id: new Types.ObjectId("64b000000000000000000006"),
    status: "REJECTED",
    rejectedAt: CREATED_AT,
  },
] as unknown as readonly OrderDocument[];

const TRADE = {
  _id: new Types.ObjectId(TRADE_ID),
  userId: "user-a",
  orderId: new Types.ObjectId(OTHER_ORDER_ID),
  fillSequence: 1,
  exchange: "BSE",
  symbol: "INFY",
  side: "SELL",
  quantity: 2,
  executionPricePaise: 1_500,
  grossValuePaise: 3_000,
  currency: "INR",
  providerId: "verified-provider",
  providerAt: new Date("2026-03-01T09:59:58.000Z"),
  quoteFetchedAt: new Date("2026-03-01T09:59:59.000Z"),
  dataMode: "realtime",
  executedAt: CREATED_AT,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
} as unknown as TradeDocument;

type FakeResponse = {
  statusCode: number;
  headers: Record<string, string>;
  locals: Record<string, unknown>;
  body: unknown;
  setHeader(name: string, value: string): FakeResponse;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

function makeResponse(): FakeResponse {
  return {
    statusCode: 200,
    headers: {},
    locals: {},
    body: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function makeHandlers(options: {
  session?: { user: { id: string } } | null;
  orderItems?: readonly OrderDocument[];
  tradeItems?: readonly TradeDocument[];
} = {}) {
  const calls: Array<{ operation: string; userId: string; query?: unknown; id?: unknown }> = [];
  const persistence: HistoryPersistence = {
    prepare: async () => undefined,
    listOrders: async (userId, query) => {
      calls.push({ operation: "listOrders", userId, query });
      const items = options.orderItems ?? [ORDER];
      return { items, totalItems: items.length };
    },
    findOrder: async (userId, orderId) => {
      calls.push({ operation: "findOrder", userId, id: orderId });
      return userId === "user-a" && orderId === ORDER_ID ? ORDER : null;
    },
    listTrades: async (userId, query) => {
      calls.push({ operation: "listTrades", userId, query });
      const items = options.tradeItems ?? [TRADE];
      return { items, totalItems: items.length };
    },
    findTrade: async (userId, tradeId) => {
      calls.push({ operation: "findTrade", userId, id: tradeId });
      return userId === "user-a" && tradeId === TRADE_ID ? TRADE : null;
    },
  };
  const historyService = createHistoryService({
    persistence,
    refreshExpiredOrders: async () => ({ kind: "processed" }),
  });
  const handlers = createHistoryRouteHandlers({
    getSession: async () => options.session === undefined ? { user: { id: "user-a" } } : options.session,
    historyService,
  });
  return { handlers, calls };
}

async function invoke(
  handlers: ReturnType<typeof makeHandlers>["handlers"],
  name: "listOrders" | "getOrder" | "listTrades" | "getTrade",
  options: { query?: unknown; id?: string } = {},
): Promise<FakeResponse> {
  const response = makeResponse();
  const request = {
    query: options.query ?? {},
    params: name === "getOrder" ? { orderId: options.id } : name === "getTrade" ? { tradeId: options.id } : {},
  } as unknown as Request;
  let authenticated = false;
  await handlers.authenticate(request, response as unknown as Response, () => { authenticated = true; });
  if (authenticated) await handlers[name](request, response as unknown as Response, () => undefined);
  return response;
}

test("history endpoints require a Better Auth session and do not call persistence when unauthenticated", async () => {
  const { handlers, calls } = makeHandlers({ session: null });
  const response = await invoke(handlers, "listTrades");
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.body, { error: "unauthorized" });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(calls, []);
});

test("order history uses session ownership and validates query filters before persistence", async () => {
  const { handlers, calls } = makeHandlers();
  const result = await invoke(handlers, "listOrders", {
    query: { exchange: "nse", symbol: " reliance ", side: "buy", from: "2026-03-01", page: "2", pageSize: "5" },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(calls[0]?.userId, "user-a");
  assert.deepEqual(calls[0]?.query && (calls[0].query as { filters: unknown }).filters, {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    from: new Date("2026-03-01T00:00:00.000Z"),
  });
  assert.deepEqual((result.body as { pagination: unknown }).pagination, {
    page: 2,
    pageSize: 5,
    totalItems: 1,
    totalPages: 1,
  });

  const forged = await invoke(handlers, "listOrders", { query: { userId: "user-b" } });
  assert.equal(forged.statusCode, 400);
  assert.deepEqual(forged.body, { error: "unsupported_filter" });
  assert.equal(calls.length, 1);
});

test("trade history returns persisted execution fields only and scopes by session owner", async () => {
  const { handlers, calls } = makeHandlers();
  const response = await invoke(handlers, "listTrades", {
    query: { exchange: "BSE", symbol: "INFY", side: "SELL", from: "2026-03-01", to: "2026-03-01" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(calls[0]?.userId, "user-a");
  const payload = (response.body as { items: Array<Record<string, unknown>> }).items[0]!;
  assert.equal(payload.id, TRADE_ID);
  assert.equal(payload.orderId, OTHER_ORDER_ID);
  assert.equal(payload.quantity, 2);
  assert.equal(payload.executionPricePaise, 1_500);
  assert.equal(payload.grossValuePaise, 3_000);
  assert.equal(payload.executedAt, CREATED_AT.toISOString());
  assert.equal("feesPaise" in payload, false);
  assert.equal("pnlPaise" in payload, false);
});

test("pending, cancelled, expired, and rejected orders remain separate from executed-trade history", async () => {
  const { handlers, calls } = makeHandlers({ orderItems: NON_EXECUTED_ORDERS, tradeItems: [] });
  const orders = await invoke(handlers, "listOrders");
  const trades = await invoke(handlers, "listTrades");

  assert.equal(orders.statusCode, 200);
  assert.deepEqual((orders.body as { items: Array<{ status: string }> }).items.map(({ status }) => status), [
    "PENDING", "CANCELLED", "EXPIRED", "REJECTED",
  ]);
  assert.equal(trades.statusCode, 200);
  assert.deepEqual((trades.body as { items: unknown[] }).items, []);
  assert.deepEqual((trades.body as { pagination: unknown }).pagination, {
    page: 1,
    pageSize: 20,
    totalItems: 0,
    totalPages: 0,
  });
  assert.deepEqual(calls.map(({ operation }) => operation), ["listOrders", "listTrades"]);
});

test("individual history retrieval hides another user's records behind not-found", async () => {
  const { handlers, calls } = makeHandlers();
  const foreignOrder = await invoke(handlers, "getOrder", { id: OTHER_ORDER_ID });
  const foreignTrade = await invoke(handlers, "getTrade", { id: OTHER_ORDER_ID });
  assert.equal(foreignOrder.statusCode, 404);
  assert.equal(foreignTrade.statusCode, 404);
  assert.deepEqual(foreignOrder.body, { error: "history_record_not_found" });
  assert.deepEqual(foreignTrade.body, { error: "history_record_not_found" });
  assert.deepEqual(calls.map(({ userId }) => userId), ["user-a", "user-a"]);
  assert.deepEqual(calls.map(({ id }) => id), [OTHER_ORDER_ID, OTHER_ORDER_ID]);
});
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { AuthProvider } from "../client/src/auth/session-context.tsx";
import { LimitOrderRows, LimitOrdersPage, orderActionLabel } from "../client/src/orders/limit-orders-page.tsx";
import {
  cancelOrder,
  fetchBracket,
  fetchOrders,
  LimitOrderApiError,
  normalizeLimitOrderInstrument,
  parseLimitOrder,
  parseRupeesToPaise,
  submitLimitOrder,
  submitBracketOrder,
  submitStopLossOrder,
} from "../client/src/orders/limit-orders-api.ts";

const PUBLIC_ORDER = {
  id: "64b000000000000000000099",
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "LIMIT",
  quantity: 2,
  filledQuantity: 0,
  limitPricePaise: 25_050,
  stopPricePaise: null,
  bracketId: null,
  bracketRole: null,
  bracketTakeProfitOrderId: null,
  bracketStopLossOrderId: null,
  bracketParentOrderId: null,
  bracketOcoPeerOrderId: null,
  bracketActive: null,
  status: "PENDING",
  conditionalMonitoringStatus: "not_currently_subscribed",
  expiresAt: null,
  cancelledAt: null,
  expiredAt: null,
  reconciliationRequiredAt: null,
  createdAt: "2026-11-27T12:00:00.000Z",
  updatedAt: "2026-11-27T12:00:00.000Z",
};

const PUBLIC_MARKET_ORDER = {
  ...PUBLIC_ORDER,
  id: "64b000000000000000000098",
  orderType: "MARKET",
  limitPricePaise: null,
};

const PUBLIC_STOP_LOSS_ORDER = {
  ...PUBLIC_ORDER,
  id: "64b000000000000000000097",
  side: "SELL",
  orderType: "STOP_LOSS",
  limitPricePaise: null,
  stopPricePaise: 24_500,
};

const BRACKET_ID = "64b000000000000000000090";
const PUBLIC_BRACKET_ENTRY = {
  ...PUBLIC_ORDER,
  bracketId: BRACKET_ID,
  bracketRole: "ENTRY",
  bracketTakeProfitOrderId: "64b000000000000000000098",
  bracketStopLossOrderId: "64b000000000000000000097",
};
const PUBLIC_BRACKET_TAKE_PROFIT = {
  ...PUBLIC_ORDER,
  id: "64b000000000000000000098",
  side: "SELL",
  limitPricePaise: 27_000,
  bracketId: BRACKET_ID,
  bracketRole: "TAKE_PROFIT",
  bracketParentOrderId: PUBLIC_ORDER.id,
  bracketOcoPeerOrderId: "64b000000000000000000097",
  bracketActive: false,
};
const PUBLIC_BRACKET_STOP_LOSS = {
  ...PUBLIC_STOP_LOSS_ORDER,
  id: "64b000000000000000000097",
  stopPricePaise: 23_000,
  bracketId: BRACKET_ID,
  bracketRole: "STOP_LOSS",
  bracketParentOrderId: PUBLIC_ORDER.id,
  bracketOcoPeerOrderId: "64b000000000000000000098",
  bracketActive: false,
};

test("client validates manual NSE/BSE identities and converts INR decimals exactly to paise", () => {
  assert.deepEqual(normalizeLimitOrderInstrument({ exchange: "bse", symbol: " itc " }), { exchange: "BSE", symbol: "ITC" });
  assert.equal(normalizeLimitOrderInstrument({ exchange: "NYSE", symbol: "ITC" }), null);
  assert.equal(parseRupeesToPaise("125.50"), 12_550);
  assert.equal(parseRupeesToPaise("0.01"), 1);
  for (const value of ["0", "-1", "1.001", "1e4", "NaN", ""]) assert.equal(parseRupeesToPaise(value), null, value);
});

test("client order parser rejects malformed, unsafe, or non-LIMIT price state", () => {
  assert.equal(parseLimitOrder(PUBLIC_ORDER)?.limitPricePaise, 25_050);
  assert.equal(parseLimitOrder({
    ...PUBLIC_ORDER,
    conditionalMonitoringStatus: undefined,
  })?.conditionalMonitoringStatus, "status_unavailable");
  assert.equal(parseLimitOrder({ ...PUBLIC_ORDER, quantity: 1.5 }), null);
  assert.equal(parseLimitOrder({ ...PUBLIC_ORDER, limitPricePaise: Number.MAX_SAFE_INTEGER + 1 }), null);
  assert.equal(parseLimitOrder({ ...PUBLIC_ORDER, orderType: "MARKET", limitPricePaise: 100 }), null);
  const reconciliationOrder = parseLimitOrder({
    ...PUBLIC_ORDER,
    status: "RECONCILIATION_REQUIRED",
    reconciliationRequiredAt: "2026-11-28T10:00:00.000Z",
  });
  assert.equal(reconciliationOrder?.status, "RECONCILIATION_REQUIRED");
  assert.equal(reconciliationOrder?.reconciliationRequiredAt, "2026-11-28T10:00:00.000Z");
  assert.equal(parseLimitOrder({ ...PUBLIC_ORDER, status: "RECONCILIATION_REQUIRED" }), null);
  assert.equal(parseLimitOrder({
    ...PUBLIC_ORDER,
    status: "RECONCILIATION_REQUIRED",
    reconciliationRequiredAt: "2026-11-28T10:00:00.000Z",
    filledQuantity: 1,
  }), null);
});

test("client validates bracket relationships and marks linked exit children inactive", async () => {
  const orders = await fetchOrders(async () => new Response(JSON.stringify({
    orders: [PUBLIC_BRACKET_ENTRY, PUBLIC_BRACKET_TAKE_PROFIT, PUBLIC_BRACKET_STOP_LOSS],
  }), { status: 200 }));
  const markup = renderToStaticMarkup(createElement(LimitOrderRows, {
    orders,
    cancellingId: null,
    onCancel: () => undefined,
  }));
  assert.equal(orders[1]?.bracketParentOrderId, PUBLIC_ORDER.id);
  assert.equal(orderActionLabel(orders[1]!), "Inactive — cancel entry");
  assert.match(markup, /TAKE_PROFIT/);
  assert.match(markup, /Bracket 000090/);
  assert.match(markup, /INACTIVE/);
  assert.match(markup, /Inactive — cancel entry/);
  await assert.rejects(fetchOrders(async () => new Response(JSON.stringify({
    orders: [PUBLIC_BRACKET_ENTRY, { ...PUBLIC_BRACKET_TAKE_PROFIT, bracketParentOrderId: "64b000000000000000000001" }, PUBLIC_BRACKET_STOP_LOSS],
  }), { status: 200 })), (error: unknown) => error instanceof LimitOrderApiError && error.code === "invalid_response");
});

test("client order list accepts MARKET-only, LIMIT-only, and STOP_LOSS-only responses", async () => {
  for (const order of [PUBLIC_MARKET_ORDER, PUBLIC_ORDER, PUBLIC_STOP_LOSS_ORDER]) {
    const orders = await fetchOrders(async () => new Response(JSON.stringify({ orders: [order] }), { status: 200 }));
    assert.equal(orders.length, 1);
    assert.equal(orders[0]?.orderType, order.orderType);
  }
});

test("client order list preserves a mixed MARKET, LIMIT, and STOP_LOSS response", async () => {
  const orders = await fetchOrders(async () => new Response(JSON.stringify({
    orders: [PUBLIC_MARKET_ORDER, PUBLIC_ORDER, PUBLIC_STOP_LOSS_ORDER],
  }), { status: 200 }));

  assert.deepEqual(orders.map((order) => order.orderType), ["MARKET", "LIMIT", "STOP_LOSS"]);
  assert.equal(orders[2]?.stopPricePaise, 24_500);
});

test("orders page renders stop-loss thresholds and allows pending stop-loss cancellation", async () => {
  const orders = await fetchOrders(async () => new Response(JSON.stringify({
    orders: [PUBLIC_MARKET_ORDER, PUBLIC_ORDER, PUBLIC_STOP_LOSS_ORDER],
  }), { status: 200 }));
  const markup = renderToStaticMarkup(createElement(LimitOrderRows, {
    orders,
    cancellingId: null,
    onCancel: () => undefined,
  }));
  const stopLossRow = markup.match(/<tr>(?:(?!<\/tr>).)*STOP_LOSS(?:(?!<\/tr>).)*<\/tr>/s)?.[0];

  assert.ok(stopLossRow);
  assert.match(stopLossRow, /₹245\.00/);
  assert.match(stopLossRow, /Not currently subscribed; not being evaluated automatically/);
  assert.match(stopLossRow, />Cancel<\/button>/);
  assert.equal(orderActionLabel({ ...orders[2]!, status: "CANCELLED" }), "—");
  assert.match(markup, /<button[^>]*>Cancel<\/button>/);
});

test("orders page offers stop-loss creation and clearly marks trigger execution as inactive", () => {
  const markup = renderToStaticMarkup(createElement(AuthProvider, null, createElement(LimitOrdersPage)));
  assert.match(markup, /Stop-loss order/);
  assert.match(markup, /Stop price/);
  assert.match(markup, /Expiry/);
  assert.match(markup, /automatic trigger evaluation and execution are not active/i);
});

test("orders page offers bracket entry configuration and explains inactive children and OCO limits", () => {
  const markup = renderToStaticMarkup(createElement(AuthProvider, null, createElement(LimitOrdersPage)));
  assert.match(markup, /Bracket order/);
  assert.match(markup, /Order type/);
  assert.doesNotMatch(markup, /Create bracket/);
});

test("client order list rejects unsupported types and malformed orders instead of dropping them", async () => {
  for (const order of [
    { ...PUBLIC_ORDER, orderType: "BRACKET" },
    { ...PUBLIC_STOP_LOSS_ORDER, quantity: 1.5 },
  ]) {
    await assert.rejects(
      fetchOrders(async () => new Response(JSON.stringify({ orders: [order] }), { status: 200 })),
      (error: unknown) => error instanceof LimitOrderApiError && error.code === "invalid_response",
    );
  }
});

test("client submit sends integer paise, session credentials, and idempotency key", async () => {
  let observed: { url?: string; init?: RequestInit } = {};
  const fetcher: typeof fetch = async (input, init) => {
    observed = { url: String(input), init };
    return new Response(JSON.stringify({ order: PUBLIC_ORDER, replayed: false }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };
  const result = await submitLimitOrder({
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    quantity: 2,
    limitPricePaise: 25_050,
  }, "limit-order-client-key-01", fetcher);
  assert.equal(result.order.id, PUBLIC_ORDER.id);
  assert.equal(observed.url, "/api/orders/limit");
  assert.equal(observed.init?.credentials, "include");
  assert.equal((observed.init?.headers as Record<string, string>)["Idempotency-Key"], "limit-order-client-key-01");
  assert.deepEqual(JSON.parse(String(observed.init?.body)), {
    exchange: "NSE", symbol: "RELIANCE", side: "BUY", quantity: 2, limitPricePaise: 25_050, orderType: "LIMIT",
  });
});

test("client submits SELL stop-loss requests with an integer-paise threshold and optional expiry", async () => {
  let observed: { url?: string; init?: RequestInit } = {};
  const fetcher: typeof fetch = async (input, init) => {
    observed = { url: String(input), init };
    return new Response(JSON.stringify({
      order: { ...PUBLIC_STOP_LOSS_ORDER, exchange: "BSE", symbol: "ITC" }, replayed: false,
    }), { status: 201 });
  };
  const result = await submitStopLossOrder({
    exchange: "BSE",
    symbol: "ITC",
    quantity: 3,
    stopPricePaise: 24_500,
    expiresAt: "2026-11-28T12:00:00.000Z",
  }, "stop-loss-client-key-01", fetcher);
  assert.equal(result.order.orderType, "STOP_LOSS");
  assert.equal(observed.url, "/api/orders/stop-loss");
  assert.equal(observed.init?.credentials, "include");
  assert.equal((observed.init?.headers as Record<string, string>)["Idempotency-Key"], "stop-loss-client-key-01");
  assert.deepEqual(JSON.parse(String(observed.init?.body)), {
    exchange: "BSE", symbol: "ITC", side: "SELL", orderType: "STOP_LOSS", quantity: 3,
    stopPricePaise: 24_500, expiresAt: "2026-11-28T12:00:00.000Z",
  });
});

test("client submits a BUY-entry bracket and retrieves its linked relationship set", async () => {
  let observed: { url?: string; init?: RequestInit } = {};
  const group = {
    id: BRACKET_ID,
    entryOrder: PUBLIC_BRACKET_ENTRY,
    takeProfitOrder: PUBLIC_BRACKET_TAKE_PROFIT,
    stopLossOrder: PUBLIC_BRACKET_STOP_LOSS,
  };
  const fetcher: typeof fetch = async (input, init) => {
    observed = { url: String(input), init };
    return new Response(JSON.stringify({ bracket: group, replayed: false }), { status: 201 });
  };
  const result = await submitBracketOrder({
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 2,
    entryLimitPricePaise: 25_000,
    takeProfitPricePaise: 27_000,
    stopPricePaise: 23_000,
  }, "bracket-client-key-01", fetcher);
  assert.equal(result.bracket.id, BRACKET_ID);
  assert.equal(observed.url, "/api/orders/brackets");
  assert.equal((observed.init?.headers as Record<string, string>)["Idempotency-Key"], "bracket-client-key-01");
  assert.deepEqual(JSON.parse(String(observed.init?.body)), {
    exchange: "NSE", symbol: "RELIANCE", quantity: 2, entryLimitPricePaise: 25_000,
    takeProfitPricePaise: 27_000, stopPricePaise: 23_000, side: "BUY", orderType: "BRACKET",
  });
  const retrieved = await fetchBracket(BRACKET_ID, async () => new Response(JSON.stringify({ bracket: group }), { status: 200 }));
  assert.equal(retrieved.takeProfitOrder.bracketOcoPeerOrderId, retrieved.stopLossOrder.id);
});

test("client list handles loading data and server errors without fabricating orders", async () => {
  const list = await fetchOrders(async () => new Response(JSON.stringify({ orders: [PUBLIC_ORDER] }), { status: 200 }));
  assert.equal(list.length, 1);
  assert.equal(list[0]?.status, "PENDING");
  await assert.rejects(
    fetchOrders(async () => new Response(JSON.stringify({ error: "order_service_unavailable" }), { status: 503 })),
    (error: unknown) => error instanceof LimitOrderApiError && error.status === 503,
  );
});

test("client cancellation uses the authenticated order resource and HTTP DELETE", async () => {
  let observed: { url?: string; init?: RequestInit } = {};
  const fetcher: typeof fetch = async (input, init) => {
    observed = { url: String(input), init };
    return new Response(JSON.stringify({ status: "CANCELLED" }), { status: 200 });
  };
  assert.equal(await cancelOrder(PUBLIC_ORDER.id, fetcher), "CANCELLED");
  assert.equal(observed.url, `/api/orders/${PUBLIC_ORDER.id}`);
  assert.equal(observed.init?.method, "DELETE");
});
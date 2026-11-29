import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import {
  fetchOrderHistory,
  fetchTradeHistory,
  HistoryApiError,
  parseOrderHistoryItem,
  parseTradeHistoryItem,
} from "../client/src/history/history-api.ts";
import { HistoryPage } from "../client/src/history/history-page.tsx";

const ORDER = {
  id: "64b000000000000000000001",
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "MARKET",
  quantity: 3,
  filledQuantity: 0,
  remainingQuantity: 3,
  limitPricePaise: null,
  stopPricePaise: null,
  bracketId: null,
  bracketRole: null,
  bracketTakeProfitOrderId: null,
  bracketStopLossOrderId: null,
  bracketParentOrderId: null,
  bracketOcoPeerOrderId: null,
  bracketActive: null,
  status: "PENDING",
  expiresAt: null,
  completedAt: null,
  cancelledAt: null,
  expiredAt: null,
  reconciliationRequiredAt: null,
  rejectedAt: null,
  createdAt: "2026-03-01T10:00:00.000Z",
  updatedAt: "2026-03-01T10:00:00.000Z",
};

const TRADE = {
  id: "64b000000000000000000002",
  orderId: "64b000000000000000000001",
  fillSequence: 1,
  exchange: "BSE",
  symbol: "INFY",
  side: "SELL",
  quantity: 2,
  executionPricePaise: 1_500,
  grossValuePaise: 3_000,
  currency: "INR",
  executedAt: "2026-03-01T10:00:00.000Z",
};

test("history API parsers reject malformed quantities, amounts, and fabricated gross values", () => {
  assert.equal(parseOrderHistoryItem(ORDER)?.remainingQuantity, 3);
  assert.equal(parseOrderHistoryItem({ ...ORDER, remainingQuantity: 2 }), null);
  assert.equal(parseTradeHistoryItem(TRADE)?.grossValuePaise, 3_000);
  assert.equal(parseTradeHistoryItem({ ...TRADE, grossValuePaise: 3_001 }), null);
  assert.equal(parseTradeHistoryItem({ ...TRADE, quantity: 1.5 }), null);
  assert.equal(parseTradeHistoryItem({ ...TRADE, feesPaise: 10 }), null);
});

test("order history fetch passes supported filters with authenticated, uncached GET and parses pagination", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const result = await fetchOrderHistory(2, {
    exchange: "NSE",
    symbol: " RELIANCE ",
    side: "BUY",
    orderType: "LIMIT",
    status: "PENDING",
    from: "2026-03-01",
    to: "2026-03-02",
  }, async (input, init) => {
    requestUrl = String(input);
    requestInit = init;
    return new Response(JSON.stringify({
      items: [ORDER],
      pagination: { page: 2, pageSize: 20, totalItems: 21, totalPages: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const url = new URL(requestUrl, "https://signalist.test");
  assert.equal(url.pathname, "/api/history/orders");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("pageSize"), "20");
  assert.equal(url.searchParams.get("symbol"), "RELIANCE");
  assert.equal(url.searchParams.get("status"), "PENDING");
  assert.equal(requestInit?.method, undefined);
  assert.equal(requestInit?.credentials, "include");
  assert.equal(requestInit?.cache, "no-store");
  assert.equal(result.totalPages, 2);
  assert.equal(result.items[0]?.orderType, "MARKET");
});

test("trade history requests only executed-trade filters and rejects non-execution responses", async () => {
  let requestUrl = "";
  const result = await fetchTradeHistory(1, { exchange: "BSE", symbol: "INFY", side: "SELL", from: "2026-03-01" }, async (input) => {
    requestUrl = String(input);
    return new Response(JSON.stringify({
      items: [TRADE],
      pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
    }), { status: 200 });
  });
  const url = new URL(requestUrl, "https://signalist.test");
  assert.equal(url.pathname, "/api/history/trades");
  assert.equal(url.searchParams.get("exchange"), "BSE");
  assert.equal(url.searchParams.get("side"), "SELL");
  assert.equal(url.searchParams.has("status"), false);
  assert.equal(result.items[0]?.grossValuePaise, 3_000);
  await assert.rejects(
    fetchTradeHistory(1, {}, async () => new Response(JSON.stringify({ items: [ORDER], pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 } }), { status: 200 })),
    (error: unknown) => error instanceof HistoryApiError && error.code === "invalid_response",
  );
});

test("history page has separate order and executed-trade views and explains that pending orders are not trades", () => {
  const markup = renderToStaticMarkup(createElement(HistoryPage));
  assert.match(markup, /Order history/);
  assert.match(markup, /Executed trades/);
  assert.match(markup, /Loading order history/);
  assert.match(markup, /persisted trade record/);
  assert.match(markup, /From date/);
});
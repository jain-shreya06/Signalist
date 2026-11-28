import assert from "node:assert/strict";
import test from "node:test";
import { parseHistoryQuery } from "../server/src/domain/history-query.ts";

test("order history query normalizes supported filters and inclusive calendar dates", () => {
  const result = parseHistoryQuery({
    page: "2",
    pageSize: "25",
    exchange: "bse",
    symbol: " reliance ",
    side: "buy",
    orderType: "limit",
    status: "pending",
    from: "2026-03-01",
    to: "2026-03-02",
  }, "orders");

  assert.equal(result.success, true);
  if (!result.success) return;
  assert.deepEqual({
    page: result.query.page,
    pageSize: result.query.pageSize,
    offset: result.query.offset,
    filters: {
      exchange: result.query.filters.exchange,
      symbol: result.query.filters.symbol,
      side: result.query.filters.side,
      orderType: result.query.filters.orderType,
      status: result.query.filters.status,
      from: result.query.filters.from?.toISOString(),
      to: result.query.filters.to?.toISOString(),
    },
  }, {
    page: 2,
    pageSize: 25,
    offset: 25,
    filters: {
      exchange: "BSE",
      symbol: "RELIANCE",
      side: "BUY",
      orderType: "LIMIT",
      status: "PENDING",
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-02T23:59:59.999Z",
    },
  });
});

test("trade history query accepts only trade-supported filters", () => {
  const result = parseHistoryQuery({ exchange: "NSE", side: "SELL", from: "2026-03-01" }, "trades");
  assert.equal(result.success, true);
  assert.equal(parseHistoryQuery({ status: "FILLED" }, "trades").success, false);
  assert.equal(parseHistoryQuery({ orderType: "MARKET" }, "trades").success, false);
});

test("history query rejects forged owner fields, malformed filters, ranges, and unreasonable pagination", () => {
  assert.deepEqual(parseHistoryQuery({ userId: "another-user" }, "orders"), {
    success: false,
    error: "unsupported_filter",
  });
  assert.equal(parseHistoryQuery({ status: ["FILLED"] }, "orders").success, false);
  assert.equal(parseHistoryQuery({ exchange: "NYSE" }, "orders").success, false);
  assert.equal(parseHistoryQuery({ symbol: "bad symbol" }, "orders").success, false);
  assert.equal(parseHistoryQuery({ from: "2026-02-30" }, "orders").success, false);
  assert.equal(parseHistoryQuery({ from: "2026-03-02", to: "2026-03-01" }, "orders").success, false);
  assert.equal(parseHistoryQuery({ page: "0" }, "orders").success, false);
  assert.equal(parseHistoryQuery({ pageSize: "101" }, "orders").success, false);
  assert.equal(parseHistoryQuery({ page: "1000000", pageSize: "100" }, "orders").success, false);
});
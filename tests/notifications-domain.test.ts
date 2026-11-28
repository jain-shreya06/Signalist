import assert from "node:assert/strict";
import test from "node:test";
import {
  createOrderNotificationEvent,
  createPriceAlertNotificationEvent,
  formatPaise,
  isValidNotificationId,
  parseNotificationListQuery,
} from "../server/src/domain/notifications.ts";

const ORDER_ID = "64b000000000000000000001";
const TRADE_ID = "64b000000000000000000002";
const ALERT_ID = "64b000000000000000000003";
const NOW = new Date("2026-03-01T10:00:00.000Z");

test("notification event builders create only supported order lifecycle and price-alert events", () => {
  const placed = createOrderNotificationEvent({
    userId: "user-a",
    orderId: ORDER_ID,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 3,
    eventType: "ORDER_PLACED",
    occurredAt: NOW,
  });
  assert.equal(placed.category, "ORDER_LIFECYCLE");
  assert.equal(placed.sourceEventId, `order:${ORDER_ID}:order_placed`);
  assert.match(placed.message, /BUY LIMIT order for 3 RELIANCE \(NSE\) was placed\./);

  const fill = createOrderNotificationEvent({
    userId: "user-a",
    orderId: ORDER_ID,
    sourceId: TRADE_ID,
    exchange: "BSE",
    symbol: "500325",
    side: "SELL",
    orderType: "MARKET",
    quantity: 1,
    eventType: "ORDER_FILLED",
    occurredAt: NOW,
  });
  assert.equal(fill.sourceEventId, `trade:${TRADE_ID}:order_filled`);
  assert.equal(fill.eventType, "ORDER_FILLED");

  const triggered = createPriceAlertNotificationEvent({
    userId: "user-a",
    alertId: ALERT_ID,
    exchange: "NSE",
    symbol: "INFY",
    condition: "ABOVE",
    thresholdPaise: 100_000,
    triggeredPricePaise: 100_125,
    triggeredAt: NOW,
  });
  assert.equal(triggered.category, "PRICE_ALERT");
  assert.equal(triggered.sourceEventId, `price-alert:${ALERT_ID}:triggered`);
  assert.match(triggered.message, /₹1,001\.25|₹1001\.25/);
  assert.equal(triggered.createdAt.toISOString(), NOW.toISOString());
});

test("notification event builders reject invalid owners, identifiers, amounts, and timestamps", () => {
  assert.equal(isValidNotificationId(ORDER_ID), true);
  assert.equal(isValidNotificationId("not-an-object-id"), false);
  assert.throws(() => createOrderNotificationEvent({
    userId: " ", orderId: ORDER_ID, exchange: "NSE", symbol: "RELIANCE", side: "BUY",
    orderType: "LIMIT", quantity: 1, eventType: "ORDER_PLACED", occurredAt: NOW,
  }));
  assert.throws(() => createOrderNotificationEvent({
    userId: "user-a", orderId: ORDER_ID, exchange: "NSE", symbol: "RELIANCE", side: "BUY",
    orderType: "LIMIT", quantity: 0, eventType: "ORDER_PLACED", occurredAt: NOW,
  }));
  assert.throws(() => createPriceAlertNotificationEvent({
    userId: "user-a", alertId: ALERT_ID, exchange: "NSE", symbol: "INFY", condition: "BELOW",
    thresholdPaise: 100, triggeredPricePaise: Number.MAX_SAFE_INTEGER + 1, triggeredAt: NOW,
  }));
  assert.throws(() => createPriceAlertNotificationEvent({
    userId: "user-a", alertId: ALERT_ID, exchange: "NSE", symbol: "INFY", condition: "ABOVE",
    thresholdPaise: 100, triggeredPricePaise: 110, triggeredAt: new Date("invalid"),
  }));
});

test("notification pagination and read filters are validated and bounded", () => {
  assert.deepEqual(parseNotificationListQuery({}), {
    success: true,
    query: { page: 1, pageSize: 20, offset: 0 },
  });
  assert.deepEqual(parseNotificationListQuery({ page: "3", pageSize: "25", readState: "unread" }), {
    success: true,
    query: { page: 3, pageSize: 25, offset: 50, readState: "unread" },
  });
  for (const value of [
    { page: "0" },
    { page: "1.5" },
    { page: "9007199254740992" },
    { pageSize: "101" },
    { page: "1000000", pageSize: "100" },
    { readState: "archived" },
    { ownerId: "user-b" },
  ]) assert.equal(parseNotificationListQuery(value).success, false);
  assert.equal(formatPaise(100_125), "₹1001.25");
  assert.throws(() => formatPaise(Number.MAX_SAFE_INTEGER + 1));
});
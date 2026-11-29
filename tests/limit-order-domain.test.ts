import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateLimitOrderNotionalPaise,
  validateLimitOrderRequest,
} from "../server/src/domain/limit-order-request.ts";
import {
  calculateStopLossNotionalPaise,
  isStopLossTriggerSatisfied,
  validateStopLossOrderRequest,
} from "../server/src/domain/stop-loss-order-request.ts";
import { calculateStopLossReservation } from "../server/src/domain/stop-loss-order-rules.ts";
import {
  calculateLimitOrderReservation,
  validateLimitOrderTransition,
} from "../server/src/domain/limit-order-rules.ts";
import { createLimitOrderRequestFingerprint, createOrderRequestFingerprint } from "../server/src/domain/order-idempotency.ts";
import { Order } from "../server/src/models/order.model.ts";
import { validateBracketOrderRequest } from "../server/src/domain/bracket-order-request.ts";
import { Types } from "mongoose";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const VALID_REQUEST = {
  exchange: "nse",
  symbol: " reliance ",
  side: "BUY",
  orderType: "LIMIT",
  quantity: 3,
  limitPricePaise: 25_050,
};
const EXECUTION_AT = new Date("2026-11-27T12:00:00.000Z");
const VALID_EXECUTION = {
  executionPricePaise: 12_500,
  currency: "INR",
  providerId: "test-provider",
  providerAt: new Date(EXECUTION_AT.getTime() - 2_000),
  quoteFetchedAt: new Date(EXECUTION_AT.getTime() - 1_000),
  dataMode: "realtime",
  executedAt: EXECUTION_AT,
};
const VALID_BRACKET_REQUEST = {
  exchange: "bSe",
  symbol: " reliance ",
  side: "BUY",
  orderType: "BRACKET",
  quantity: 2,
  entryLimitPricePaise: 25_000,
  takeProfitPricePaise: 27_000,
  stopPricePaise: 23_000,
};

test("bracket request validates canonical BUY-entry identity, price relationships, and whole shares", () => {
  const result = validateBracketOrderRequest(VALID_BRACKET_REQUEST, NOW);
  assert.equal(result.success, true);
  assert.deepEqual(result.success && result.request, {
    exchange: "BSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "BRACKET",
    quantity: 2,
    entryLimitPricePaise: 25_000,
    takeProfitPricePaise: 27_000,
    stopPricePaise: 23_000,
  });
});

test("bracket request rejects unsupported, malformed, unsafe, ambiguous, and invalidly priced requests", () => {
  for (const patch of [
    { side: "SELL" },
    { side: "BUY " },
    { orderType: "LIMIT" },
    { exchange: "NYSE" },
    { symbol: "BAD SYMBOL" },
    { quantity: 1.5 },
    { quantity: Number.MAX_SAFE_INTEGER },
    { entryLimitPricePaise: 0 },
    { entryLimitPricePaise: Number.MAX_SAFE_INTEGER + 1 },
    { takeProfitPricePaise: 25_000 },
    { stopPricePaise: 25_000 },
    { userId: "forged-owner" },
    { expiresAt: "not-a-date" },
  ]) {
    assert.equal(validateBracketOrderRequest({ ...VALID_BRACKET_REQUEST, ...patch }, NOW).success, false, JSON.stringify(patch));
  }
  assert.equal(validateBracketOrderRequest({ ...VALID_BRACKET_REQUEST, expiresAt: "2026-11-27T11:59:59.000Z" }, NOW).success, false);
});

test("valid BUY and SELL limit requests normalize canonical NSE/BSE identity", () => {
  const buy = validateLimitOrderRequest(VALID_REQUEST, NOW);
  const sell = validateLimitOrderRequest({ ...VALID_REQUEST, exchange: "bSe", side: "SELL" }, NOW);
  assert.equal(buy.success, true);
  assert.deepEqual(buy.success && buy.request, {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 3,
    limitPricePaise: 25_050,
  });
  assert.equal(sell.success && sell.request.exchange, "BSE");
  assert.equal(sell.success && sell.request.side, "SELL");
  assert.equal(calculateLimitOrderNotionalPaise(3, 25_050), 75_150);
});

test("SELL stop-loss validates a canonical instrument and reserves whole shares", () => {
  const stop = validateStopLossOrderRequest({
    exchange: "bSe",
    symbol: " reliance ",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 3,
    stopPricePaise: 24_500,
  }, NOW);
  assert.equal(stop.success, true);
  assert.deepEqual(stop.success && stop.request, {
    exchange: "BSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 3,
    stopPricePaise: 24_500,
  });
  assert.deepEqual(calculateStopLossReservation({ side: "SELL", quantity: 3 }), { kind: "shares", quantity: 3 });
  assert.equal(calculateStopLossReservation({ side: "BUY", quantity: 3 }), null);
});

test("stop-loss trigger semantics are directional and do not accept invalid prices", () => {
  assert.equal(isStopLossTriggerSatisfied("SELL", 24_500, 24_500), true);
  assert.equal(isStopLossTriggerSatisfied("SELL", 24_499, 24_500), true);
  assert.equal(isStopLossTriggerSatisfied("SELL", 24_501, 24_500), false);
  assert.equal(isStopLossTriggerSatisfied("BUY", 24_500, 24_500), true);
  assert.equal(isStopLossTriggerSatisfied("BUY", 24_501, 24_500), true);
  assert.equal(isStopLossTriggerSatisfied("BUY", 24_499, 24_500), false);
  assert.equal(isStopLossTriggerSatisfied("SELL", 0, 24_500), false);
});

test("stop-loss validation rejects unsupported BUY, invalid price, quantity, instrument, and unsafe notional", () => {
  const valid = {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 25_000,
  };
  for (const patch of [
    { side: "BUY" },
    { stopPricePaise: 0 },
    { stopPricePaise: -1 },
    { stopPricePaise: Number.MAX_SAFE_INTEGER + 1 },
    { quantity: 1.5 },
    { exchange: "NYSE" },
    { symbol: "BAD SYMBOL" },
    { userId: "forged-owner" },
    { quantity: Number.MAX_SAFE_INTEGER, stopPricePaise: 2 },
  ]) {
    assert.equal(validateStopLossOrderRequest({ ...valid, ...patch }, NOW).success, false, JSON.stringify(patch));
  }
  assert.equal(calculateStopLossNotionalPaise(Number.MAX_SAFE_INTEGER, 2), null);
  assert.equal(validateStopLossOrderRequest({ ...valid, quantity: Number.MAX_SAFE_INTEGER, stopPricePaise: 2 }, NOW).success, false);
});

test("stop-loss validation requires exact SELL type and valid future expiry", () => {
  const valid = {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 25_000,
  };
  assert.equal(validateStopLossOrderRequest({ ...valid, expiresAt: "2026-11-28T12:00:00.000Z" }, NOW).success, true);
  for (const patch of [
    { side: "sell" },
    { side: "HOLD" },
    { orderType: "LIMIT" },
    { quantity: "2" },
    { stopPricePaise: "25000" },
    { expiresAt: "2026-11-27T11:59:59.999Z" },
    { expiresAt: "2026-11-28" },
    { expiresAt: null },
  ]) {
    assert.equal(validateStopLossOrderRequest({ ...valid, ...patch }, NOW).success, false, JSON.stringify(patch));
  }
});

test("limit validation rejects zero, negative, fractional, unsafe, and nonnumeric quantities", () => {
  for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(validateLimitOrderRequest({ ...VALID_REQUEST, quantity }, NOW).success, false, String(quantity));
  }
});

test("limit validation rejects zero, negative, fractional, unsafe, and overflowing prices", () => {
  for (const limitPricePaise of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "25050", Number.NaN]) {
    assert.equal(validateLimitOrderRequest({ ...VALID_REQUEST, limitPricePaise }, NOW).success, false, String(limitPricePaise));
  }
  assert.equal(calculateLimitOrderNotionalPaise(Number.MAX_SAFE_INTEGER, 2), null);
  assert.equal(validateLimitOrderRequest({ ...VALID_REQUEST, quantity: Number.MAX_SAFE_INTEGER, limitPricePaise: 2 }, NOW).success, false);
});

test("limit validation rejects unsupported exchange, invalid identity, side, type, and forged owner fields", () => {
  for (const patch of [
    { exchange: "NYSE" },
    { symbol: "BAD SYMBOL" },
    { side: "HOLD" },
    { orderType: "MARKET" },
    { userId: "forged-owner" },
  ]) {
    assert.equal(validateLimitOrderRequest({ ...VALID_REQUEST, ...patch }, NOW).success, false, JSON.stringify(patch));
  }
});

test("limit expiry accepts only exact future UTC timestamps", () => {
  const future = "2026-11-28T12:00:00.000Z";
  assert.equal(validateLimitOrderRequest({ ...VALID_REQUEST, expiresAt: future }, NOW).success, true);
  for (const expiresAt of ["bad-date", "2026-11-27", "2026-11-26T12:00:00.000Z", null, 123]) {
    assert.equal(validateLimitOrderRequest({ ...VALID_REQUEST, expiresAt }, NOW).success, false, String(expiresAt));
  }
});

test("limit lifecycle only permits cancellation or expiry from an open unfilled limit order", () => {
  const openOrder = {
    orderType: "LIMIT" as const,
    status: "PENDING" as const,
    quantity: 2,
    filledQuantity: 0,
    expiresAt: new Date("2026-11-28T12:00:00.000Z"),
  };
  assert.deepEqual(validateLimitOrderTransition(openOrder, "CANCELLED", NOW), { success: true });
  assert.deepEqual(validateLimitOrderTransition(openOrder, "EXPIRED", NOW), { success: false, error: "invalid_expiry" });
  assert.deepEqual(validateLimitOrderTransition({ ...openOrder, expiresAt: new Date("2026-11-27T11:00:00.000Z") }, "EXPIRED", NOW), { success: true });
  assert.deepEqual(validateLimitOrderTransition({ ...openOrder, status: "FILLED" }, "CANCELLED", NOW), { success: false, error: "invalid_transition" });
  assert.deepEqual(validateLimitOrderTransition({ ...openOrder, orderType: "MARKET" }, "CANCELLED", NOW), { success: false, error: "invalid_transition" });
});

test("limit reservations map BUY notional to cash and SELL quantity to shares", () => {
  assert.deepEqual(calculateLimitOrderReservation({ side: "BUY", quantity: 3, limitPricePaise: 250 }), {
    kind: "cash",
    amountPaise: 750,
  });
  assert.deepEqual(calculateLimitOrderReservation({ side: "SELL", quantity: 3, limitPricePaise: 250 }), {
    kind: "shares",
    quantity: 3,
  });
  assert.equal(calculateLimitOrderReservation({ side: "BUY", quantity: 3, limitPricePaise: undefined }), null);
});

test("idempotency fingerprint is stable for canonical equivalents and includes expiry", () => {
  assert.equal(
    createLimitOrderRequestFingerprint("user-a", VALID_REQUEST),
    createLimitOrderRequestFingerprint("user-a", { ...VALID_REQUEST, exchange: "NSE", symbol: "RELIANCE" }),
  );
  assert.notEqual(
    createLimitOrderRequestFingerprint("user-a", { ...VALID_REQUEST, expiresAt: "2026-11-28T12:00:00.000Z" }),
    createLimitOrderRequestFingerprint("user-a", { ...VALID_REQUEST, expiresAt: "2026-11-29T12:00:00.000Z" }),
  );
});

test("stop-loss fingerprints use canonical identity and include trigger price and expiry", () => {
  const request = {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 24_500,
  };
  const canonicalEquivalent = { ...request, exchange: "nse", symbol: " reliance " };
  assert.equal(
    createOrderRequestFingerprint("user-a", request),
    createOrderRequestFingerprint("user-a", canonicalEquivalent),
  );
  assert.notEqual(
    createOrderRequestFingerprint("user-a", request),
    createOrderRequestFingerprint("user-a", { ...request, stopPricePaise: 24_400 }),
  );
});

test("persisted Order model accepts a valid limit price and rejects missing or unsafe price", () => {
  const valid = new Order({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 2,
    limitPricePaise: 12_500,
  });
  assert.equal(valid.validateSync(), undefined);
  assert.ok(new Order({ ...valid.toObject(), limitPricePaise: 0 }).validateSync()?.errors.limitPricePaise);
  assert.ok(new Order({ ...valid.toObject(), limitPricePaise: Number.MAX_SAFE_INTEGER + 1 }).validateSync()?.errors.limitPricePaise);
});

test("persisted Order model requires a safe stop price only for STOP_LOSS orders", () => {
  const valid = new Order({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 12_500,
  });
  assert.equal(valid.validateSync(), undefined);
  assert.ok(new Order({ ...valid.toObject(), side: "BUY" }).validateSync()?.errors.side);
  assert.ok(new Order({ ...valid.toObject(), stopPricePaise: 0 }).validateSync()?.errors.stopPricePaise);
  assert.ok(new Order({ ...valid.toObject(), stopPricePaise: undefined }).validateSync()?.errors.stopPricePaise);
  assert.ok(new Order({ ...valid.toObject(), limitPricePaise: 100 }).validateSync()?.errors.limitPricePaise);
});

test("persisted STOP_LOSS orders cannot be FILLED through generic lifecycle metadata", () => {
  const invalidFill = new Order({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    filledQuantity: 2,
    stopPricePaise: 12_500,
    status: "FILLED",
    execution: VALID_EXECUTION,
    completedAt: EXECUTION_AT,
  });

  assert.ok(invalidFill.validateSync()?.errors.status);
});

test("persisted pending, cancelled, and expired STOP_LOSS orders remain valid", () => {
  const pending = {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 12_500,
  };

  assert.equal(new Order(pending).validateSync(), undefined);
  assert.equal(new Order({ ...pending, status: "CANCELLED", cancelledAt: EXECUTION_AT }).validateSync(), undefined);
  assert.equal(new Order({ ...pending, status: "EXPIRED", expiredAt: EXECUTION_AT }).validateSync(), undefined);
});

test("reconciliation-held conditional orders require an explicit timestamp and keep zero fills", () => {
  const pending = {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 12_500,
  };

  assert.equal(new Order({
    ...pending,
    status: "RECONCILIATION_REQUIRED",
    reconciliationRequiredAt: EXECUTION_AT,
  }).validateSync(), undefined);
  assert.ok(new Order({
    ...pending,
    status: "RECONCILIATION_REQUIRED",
  }).validateSync()?.errors.status);
  assert.ok(new Order({
    ...pending,
    status: "RECONCILIATION_REQUIRED",
    filledQuantity: 1,
    reconciliationRequiredAt: EXECUTION_AT,
  }).validateSync()?.errors.status);
});

test("persisted MARKET and LIMIT fills remain valid with execution provenance", () => {
  const filled = {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    quantity: 2,
    filledQuantity: 2,
    status: "FILLED",
    execution: VALID_EXECUTION,
    completedAt: EXECUTION_AT,
  };

  assert.equal(new Order({ ...filled, orderType: "MARKET" }).validateSync(), undefined);
  assert.equal(new Order({ ...filled, orderType: "LIMIT", limitPricePaise: 12_500 }).validateSync(), undefined);
});

test("persisted bracket ENTRY cannot be FILLED or REJECTED through generic lifecycle metadata", () => {
  const entry = {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 2,
    limitPricePaise: 25_000,
    bracketId: new Types.ObjectId(),
    bracketRole: "ENTRY",
    bracketTakeProfitOrderId: new Types.ObjectId(),
    bracketStopLossOrderId: new Types.ObjectId(),
  };
  const fabricatedFill = new Order({
    ...entry,
    filledQuantity: 2,
    status: "FILLED",
    execution: { ...VALID_EXECUTION, providerId: "fabricated-test-provider" },
    completedAt: EXECUTION_AT,
  });
  const unsupportedRejection = new Order({
    ...entry,
    status: "REJECTED",
    rejectionCode: "test_rejection",
    rejectedAt: EXECUTION_AT,
  });

  assert.deepEqual({
    fabricatedFillRejected: Boolean(fabricatedFill.validateSync()?.errors.status),
    unsupportedRejectionRejected: Boolean(unsupportedRejection.validateSync()?.errors.status),
  }, { fabricatedFillRejected: true, unsupportedRejectionRejected: true });
});

test("persisted bracket ENTRY remains valid while pending, cancelled, or expired", () => {
  const entry = {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 2,
    limitPricePaise: 25_000,
    bracketId: new Types.ObjectId(),
    bracketRole: "ENTRY",
    bracketTakeProfitOrderId: new Types.ObjectId(),
    bracketStopLossOrderId: new Types.ObjectId(),
  };

  assert.equal(new Order(entry).validateSync(), undefined);
  assert.equal(new Order({ ...entry, status: "CANCELLED", cancelledAt: EXECUTION_AT }).validateSync(), undefined);
  assert.equal(new Order({ ...entry, status: "EXPIRED", expiredAt: EXECUTION_AT }).validateSync(), undefined);
});

test("persisted non-bracket MARKET rejections remain valid", () => {
  const rejected = new Order({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "MARKET",
    quantity: 2,
    status: "REJECTED",
    rejectionCode: "market_rejected",
    rejectedAt: EXECUTION_AT,
  });

  assert.equal(rejected.validateSync(), undefined);
});

test("persisted bracket model requires role-specific links and inactive exit children", () => {
  const bracketId = new Types.ObjectId();
  const entryId = new Types.ObjectId();
  const takeProfitId = new Types.ObjectId();
  const stopLossId = new Types.ObjectId();
  const common = {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 2,
    filledQuantity: 0,
    status: "PENDING",
    bracketId,
  };
  const entry = new Order({
    ...common,
    _id: entryId,
    side: "BUY",
    orderType: "LIMIT",
    limitPricePaise: 25_000,
    bracketRole: "ENTRY",
    bracketTakeProfitOrderId: takeProfitId,
    bracketStopLossOrderId: stopLossId,
  });
  const takeProfit = new Order({
    ...common,
    _id: takeProfitId,
    side: "SELL",
    orderType: "LIMIT",
    limitPricePaise: 27_000,
    bracketRole: "TAKE_PROFIT",
    bracketParentOrderId: entryId,
    bracketOcoPeerOrderId: stopLossId,
    bracketActive: false,
  });
  const stopLoss = new Order({
    ...common,
    _id: stopLossId,
    side: "SELL",
    orderType: "STOP_LOSS",
    stopPricePaise: 23_000,
    bracketRole: "STOP_LOSS",
    bracketParentOrderId: entryId,
    bracketOcoPeerOrderId: takeProfitId,
    bracketActive: false,
  });
  assert.equal(entry.validateSync(), undefined);
  assert.equal(takeProfit.validateSync(), undefined);
  assert.equal(stopLoss.validateSync(), undefined);
  assert.ok(new Order({ ...takeProfit.toObject(), bracketActive: true }).validateSync()?.errors.status);
  assert.ok(new Order({ ...entry.toObject(), bracketTakeProfitOrderId: undefined }).validateSync()?.errors.status);
  assert.ok(new Order({
    ...takeProfit.toObject(),
    filledQuantity: 2,
    status: "FILLED",
    execution: VALID_EXECUTION,
    completedAt: EXECUTION_AT,
  }).validateSync()?.errors.status);
});
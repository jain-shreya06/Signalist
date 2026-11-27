import assert from "node:assert/strict";
import test from "node:test";
import {
  validateAggregateFillState,
  validateTradeMatchesOrder,
  type AggregateFillStateInput,
  type OrderTradeMatchOrder,
  type OrderTradeMatchTrade,
} from "../server/src/domain/trade-rules.ts";
import type { OrderStatus } from "../server/src/domain/trading.types.js";

const ORDER_ID = "507f1f77bcf86cd799439011";

const VALID_ORDER: OrderTradeMatchOrder = {
  _id: ORDER_ID,
  userId: "auth-user-1",
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
};

const VALID_TRADE: OrderTradeMatchTrade = {
  orderId: ORDER_ID,
  userId: "auth-user-1",
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
};

function matchResult(
  orderOverrides: Partial<OrderTradeMatchOrder> = {},
  tradeOverrides: Partial<OrderTradeMatchTrade> = {},
) {
  return validateTradeMatchesOrder(
    { ...VALID_ORDER, ...orderOverrides },
    { ...VALID_TRADE, ...tradeOverrides },
  );
}

const VALID_AGGREGATE: AggregateFillStateInput = {
  orderedQuantity: 5,
  aggregateFilledQuantity: 0,
  recordedFilledQuantity: 0,
  status: "PENDING",
};

function aggregateResult(overrides: Partial<AggregateFillStateInput> = {}) {
  return validateAggregateFillState({ ...VALID_AGGREGATE, ...overrides });
}

test("matching Trade and Order identities succeed", () => {
  assert.deepEqual(validateTradeMatchesOrder(VALID_ORDER, VALID_TRADE), { success: true });

  const objectIdOrder = {
    ...VALID_ORDER,
    _id: { toHexString: () => ORDER_ID },
  };
  const stringIdTrade = { ...VALID_TRADE, orderId: ORDER_ID.toUpperCase() };
  assert.deepEqual(validateTradeMatchesOrder(objectIdOrder, stringIdTrade), { success: true });
});

test("Trade and Order mismatches return field-specific errors", () => {
  const cases: Array<{
    order?: Partial<OrderTradeMatchOrder>;
    trade?: Partial<OrderTradeMatchTrade>;
    error: string;
  }> = [
    { trade: { userId: "auth-user-2" }, error: "user_id_mismatch" },
    { trade: { orderId: "507f1f77bcf86cd799439012" }, error: "order_id_mismatch" },
    { trade: { exchange: "BSE" }, error: "exchange_mismatch" },
    { trade: { symbol: "TCS" }, error: "symbol_mismatch" },
    { trade: { side: "SELL" }, error: "side_mismatch" },
  ];

  for (const { order, trade, error } of cases) {
    assert.deepEqual(matchResult(order, trade), { success: false, error });
  }
});

test("symbol matching uses the existing trim-and-uppercase normalization", () => {
  assert.deepEqual(
    matchResult(
      { symbol: "  reliance " },
      { symbol: "ReLiAnCe" },
    ),
    { success: true },
  );
});

test("missing and malformed comparison values are rejected safely", () => {
  const invalidCases: Array<{
    order?: Partial<OrderTradeMatchOrder>;
    trade?: Partial<OrderTradeMatchTrade>;
    error: string;
  }> = [
    { order: { _id: undefined }, error: "invalid_order_id" },
    { trade: { orderId: undefined }, error: "invalid_trade_order_id" },
    { order: { _id: "not-an-object-id" }, error: "invalid_order_id" },
    {
      trade: { orderId: { toHexString: () => { throw new Error("invalid id"); } } },
      error: "invalid_trade_order_id",
    },
    { order: { userId: undefined }, error: "invalid_order_user_id" },
    { trade: { userId: " " }, error: "invalid_trade_user_id" },
    { order: { exchange: undefined }, error: "invalid_order_exchange" },
    { trade: { symbol: undefined }, error: "invalid_trade_symbol" },
    { order: { side: undefined }, error: "invalid_order_side" },
  ];

  for (const { order, trade, error } of invalidCases) {
    assert.deepEqual(matchResult(order, trade), { success: false, error });
  }
});

test("Trade-to-Order matching does not mutate either input", () => {
  const order = Object.freeze({ ...VALID_ORDER });
  const trade = Object.freeze({ ...VALID_TRADE, symbol: " reliance " });
  const orderBefore = { ...order };
  const tradeBefore = { ...trade };

  assert.deepEqual(validateTradeMatchesOrder(order, trade), { success: true });
  assert.deepEqual(order, orderBefore);
  assert.deepEqual(trade, tradeBefore);
});

test("aggregate fill validation accepts valid zero, partial, full, and cancelled states", () => {
  assert.deepEqual(aggregateResult(), { success: true });
  assert.deepEqual(
    aggregateResult({
      status: "PARTIALLY_FILLED",
      aggregateFilledQuantity: 2,
      recordedFilledQuantity: 2,
    }),
    { success: true },
  );
  assert.deepEqual(
    aggregateResult({
      status: "FILLED",
      aggregateFilledQuantity: 5,
      recordedFilledQuantity: 5,
    }),
    { success: true },
  );
  assert.deepEqual(
    aggregateResult({
      status: "CANCELLED",
      aggregateFilledQuantity: 2,
      recordedFilledQuantity: 2,
    }),
    { success: true },
  );
});

test("aggregate fill validation rejects inconsistent status boundaries", () => {
  const invalidStates: AggregateFillStateInput[] = [
    { ...VALID_AGGREGATE, status: "PARTIALLY_FILLED", aggregateFilledQuantity: 0, recordedFilledQuantity: 0 },
    { ...VALID_AGGREGATE, status: "CANCELLED", aggregateFilledQuantity: 5, recordedFilledQuantity: 5 },
    { ...VALID_AGGREGATE, status: "REJECTED", aggregateFilledQuantity: 1, recordedFilledQuantity: 1 },
    { ...VALID_AGGREGATE, status: "EXPIRED", aggregateFilledQuantity: 1, recordedFilledQuantity: 1 },
  ];

  for (const input of invalidStates) {
    assert.equal(validateAggregateFillState(input).success, false, JSON.stringify(input));
  }
});

test("aggregate fill validation rejects runtime-invalid statuses", () => {
  assert.deepEqual(
    validateAggregateFillState({
      ...VALID_AGGREGATE,
      status: "UNKNOWN" as OrderStatus,
    }),
    { success: false, error: "invalid_status" },
  );
});

test("aggregate fills must equal the Order's recorded cumulative fill quantity", () => {
  assert.deepEqual(
    aggregateResult({
      status: "PARTIALLY_FILLED",
      aggregateFilledQuantity: 2,
      recordedFilledQuantity: 3,
    }),
    { success: false, error: "aggregate_recorded_quantity_mismatch" },
  );
});

test("aggregate and recorded quantities reject invalid integer boundaries", () => {
  const invalidOrderedQuantities = [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const orderedQuantity of invalidOrderedQuantities) {
    assert.equal(
      aggregateResult({ orderedQuantity }).success,
      false,
      `orderedQuantity ${String(orderedQuantity)} should be rejected`,
    );
  }

  const invalidFillQuantities = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const aggregateFilledQuantity of invalidFillQuantities) {
    assert.equal(
      aggregateResult({ aggregateFilledQuantity }).success,
      false,
      `aggregateFilledQuantity ${String(aggregateFilledQuantity)} should be rejected`,
    );
  }
  for (const recordedFilledQuantity of invalidFillQuantities) {
    assert.equal(
      aggregateResult({ recordedFilledQuantity }).success,
      false,
      `recordedFilledQuantity ${String(recordedFilledQuantity)} should be rejected`,
    );
  }

  assert.equal(aggregateResult({ aggregateFilledQuantity: 6 }).success, false);
  assert.equal(aggregateResult({ recordedFilledQuantity: 6 }).success, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { Order, OrderSchema } from "../server/src/models/order.model.ts";
import { Position, PositionSchema } from "../server/src/models/position.model.ts";
import { Trade, TradeSchema } from "../server/src/models/trade.model.ts";

const VALID_ORDER = {
  userId: "auth-user-1",
  exchange: "NSE",
  symbol: "reliance",
  side: "BUY",
  orderType: "MARKET",
  quantity: 5,
};

const VALID_EXECUTION = {
  executionPricePaise: 25_000,
  currency: "INR",
  providerId: "finnhub",
  providerAt: new Date("2026-01-02T03:03:00.000Z"),
  quoteFetchedAt: new Date("2026-01-02T03:04:00.000Z"),
  dataMode: "realtime",
  executedAt: new Date("2026-01-02T03:04:05.000Z"),
};

const VALID_TRADE_PROVENANCE = {
  currency: "INR",
  providerId: "finnhub",
  providerAt: new Date("2026-01-02T03:03:00.000Z"),
  quoteFetchedAt: new Date("2026-01-02T03:04:00.000Z"),
  dataMode: "realtime",
};

function orderErrors(values: Record<string, unknown> = {}) {
  return new Order({ ...VALID_ORDER, ...values }).validateSync()?.errors ?? {};
}

function positionErrors(values: Record<string, unknown> = {}) {
  return new Position({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 5,
    costBasisPaise: 1_250_000,
    ...values,
  }).validateSync()?.errors ?? {};
}

function tradeErrors(values: Record<string, unknown> = {}) {
  return new Trade({
    userId: "auth-user-1",
    orderId: "507f1f77bcf86cd799439011",
    fillSequence: 1,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    quantity: 2,
    executionPricePaise: 25_000,
    grossValuePaise: 50_000,
    ...VALID_TRADE_PROVENANCE,
    executedAt: new Date("2026-01-02T03:04:05.000Z"),
    ...values,
  }).validateSync()?.errors ?? {};
}

test("order accepts normalized NSE and BSE exchange listings", () => {
  for (const exchange of ["nse", "bSe"]) {
    const order = new Order({ ...VALID_ORDER, exchange, symbol: " m&m " });
    assert.equal(order.validateSync(), undefined);
    assert.equal(order.exchange, exchange.trim().toUpperCase());
    assert.equal(order.symbol, "M&M");
    assert.equal(order.status, "PENDING");
  }
});

test("order defaults filled quantity to zero when omitted", () => {
  const order = new Order(VALID_ORDER);

  assert.equal(order.filledQuantity, 0);
  assert.equal(order.validateSync(), undefined);
});

test("order user ID cannot be changed after creation", () => {
  const order = new Order(VALID_ORDER);
  order.$isNew = false;

  order.userId = "auth-user-2";

  assert.equal(order.userId, "auth-user-1");
  assert.equal(order.validateSync(), undefined);
});

test("order rejects missing or invalid ownership, exchange, symbol, side, and type", () => {
  for (const values of [
    { userId: "" },
    { userId: " \t " },
    { userId: undefined },
    { exchange: "NYSE" },
    { exchange: "" },
    { exchange: undefined },
    { symbol: "" },
    { symbol: "RELIANCE/USER" },
    { symbol: "TOO-LONG-".repeat(4) },
    { side: "HOLD" },
    { side: undefined },
    { orderType: "STOP" },
    { orderType: undefined },
  ]) {
    assert.ok(Object.keys(orderErrors(values)).length > 0, JSON.stringify(values));
  }
});

test("order accepts BUY and SELL with MARKET orders that omit a limit price", () => {
  for (const side of ["BUY", "SELL"]) {
    const order = new Order({ ...VALID_ORDER, side });
    assert.equal(order.validateSync(), undefined);
    assert.equal(order.limitPricePaise, undefined);
  }
});

test("order accepts valid LIMIT prices and rejects invalid conditional price combinations", () => {
  const validLimit = new Order({
    ...VALID_ORDER,
    orderType: "LIMIT",
    limitPricePaise: 12_345,
  });
  assert.equal(validLimit.validateSync(), undefined);

  for (const values of [
    { orderType: "LIMIT" },
    { orderType: "LIMIT", limitPricePaise: 0 },
    { orderType: "LIMIT", limitPricePaise: -1 },
    { orderType: "LIMIT", limitPricePaise: 1.5 },
    { orderType: "LIMIT", limitPricePaise: Number.MAX_SAFE_INTEGER + 1 },
    { orderType: "MARKET", limitPricePaise: 12_345 },
    { orderType: "MARKET", limitPricePaise: null },
  ]) {
    assert.ok(orderErrors(values).limitPricePaise, JSON.stringify(values));
  }
});

test("order quantities are positive safe whole shares and fills cannot exceed the order", () => {
  for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(orderErrors({ quantity }).quantity, `quantity ${String(quantity)} should be invalid`);
  }

  for (const filledQuantity of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 6]) {
    assert.ok(
      orderErrors({ filledQuantity }).filledQuantity,
      `filledQuantity ${String(filledQuantity)} should be invalid`,
    );
  }

  assert.equal(orderErrors({ filledQuantity: 5 }).filledQuantity, undefined);
});

test("order status must agree with filled quantity", () => {
  for (const values of [
    { status: "PENDING", filledQuantity: 0 },
    { status: "PARTIALLY_FILLED", filledQuantity: 2 },
    { status: "FILLED", filledQuantity: 5, execution: VALID_EXECUTION, completedAt: VALID_EXECUTION.executedAt },
    { status: "CANCELLED", filledQuantity: 0 },
    { status: "CANCELLED", filledQuantity: 2 },
    { status: "REJECTED", filledQuantity: 0, rejectionCode: "market_closed", rejectedAt: VALID_EXECUTION.executedAt },
    { status: "EXPIRED", filledQuantity: 0 },
  ]) {
    assert.equal(Object.keys(orderErrors(values)).length, 0, JSON.stringify(values));
  }

  for (const values of [
    { status: "PENDING", filledQuantity: 1 },
    { status: "PARTIALLY_FILLED", filledQuantity: 0 },
    { status: "PARTIALLY_FILLED", filledQuantity: 5 },
    { status: "FILLED", filledQuantity: 0 },
    { status: "FILLED", filledQuantity: 4 },
    { status: "FILLED", filledQuantity: 5 },
    { status: "CANCELLED", filledQuantity: 5 },
    { status: "REJECTED", filledQuantity: 1 },
    { status: "REJECTED", filledQuantity: 0 },
    { status: "EXPIRED", filledQuantity: 2 },
    { status: "EXPIRED", filledQuantity: 5 },
  ]) {
    assert.ok(orderErrors(values).status, JSON.stringify(values));
  }
});

test("order rejects unknown status values", () => {
  assert.ok(orderErrors({ status: "UNKNOWN" }).status);
});

test("filled orders require valid real-time provenance and a matching completion timestamp", () => {
  const valid = {
    status: "FILLED",
    filledQuantity: 5,
    execution: VALID_EXECUTION,
    completedAt: VALID_EXECUTION.executedAt,
  };
  assert.equal(Object.keys(orderErrors(valid)).length, 0);

  for (const execution of [
    { ...VALID_EXECUTION, currency: "USD" },
    { ...VALID_EXECUTION, providerId: " " },
    { ...VALID_EXECUTION, dataMode: "delayed" },
    { ...VALID_EXECUTION, providerAt: new Date("2026-01-02T03:05:00.000Z") },
  ]) {
    assert.ok(orderErrors({ ...valid, execution }).status);
  }
  assert.ok(orderErrors({ ...valid, completedAt: new Date("2026-01-02T03:04:06.000Z") }).status);
});

test("rejected orders require a stable rejection code and valid timestamp", () => {
  assert.equal(Object.keys(orderErrors({
    status: "REJECTED",
    filledQuantity: 0,
    rejectionCode: "market_closed",
    rejectedAt: VALID_EXECUTION.executedAt,
  })).length, 0);
  assert.ok(orderErrors({
    status: "REJECTED",
    filledQuantity: 0,
    rejectionCode: "Market Closed",
    rejectedAt: VALID_EXECUTION.executedAt,
  }).status);
  assert.ok(orderErrors({
    status: "REJECTED",
    filledQuantity: 0,
    rejectionCode: "market_closed",
    execution: VALID_EXECUTION,
    rejectedAt: VALID_EXECUTION.executedAt,
  }).status);
});

test("position validates whole-share quantity and non-negative safe-integer cost basis", () => {
  assert.equal(new Position({
    userId: "auth-user-1",
    exchange: "BSE",
    symbol: "500325",
    quantity: 1,
    costBasisPaise: 0,
  }).validateSync(), undefined);

  for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(positionErrors({ quantity }).quantity, `quantity ${String(quantity)} should be invalid`);
  }

  for (const costBasisPaise of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(
      positionErrors({ costBasisPaise }).costBasisPaise,
      `cost basis ${String(costBasisPaise)} should be invalid`,
    );
  }
});

test("position requires a non-blank user ID", () => {
  for (const userId of [undefined, " \t "]) {
    assert.ok(positionErrors({ userId }).userId);
  }
});

test("position user ID cannot be changed after creation", () => {
  const position = new Position({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 5,
    costBasisPaise: 1_250_000,
  });
  position.$isNew = false;

  position.userId = "auth-user-2";

  assert.equal(position.userId, "auth-user-1");
  assert.equal(position.validateSync(), undefined);
});

test("position exchange and symbol cannot be changed after creation", () => {
  const position = new Position({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 5,
    costBasisPaise: 1_250_000,
  });
  position.$isNew = false;

  position.exchange = "BSE";
  position.symbol = "TCS";

  assert.equal(position.exchange, "NSE");
  assert.equal(position.symbol, "RELIANCE");
  assert.equal(position.validateSync(), undefined);
});

test("Position query updates reject identity changes across update operators", async () => {
  const identityUpdateQueries: Array<() => Promise<unknown>> = [
    () => Position.updateOne({ _id: "position-1" }, { $set: { userId: "auth-user-2" } }).exec(),
    () => Position.updateOne({ _id: "position-1" }, { $unset: { exchange: 1 } }).exec(),
    () => Position.updateOne({ _id: "position-1" }, { $rename: { symbol: "previousSymbol" } }).exec(),
    () => Position.updateOne({ _id: "position-1" }, { $rename: { previousSymbol: "symbol" } }).exec(),
    () => Position.updateMany({ userId: "auth-user-1" }, { $set: { exchange: "BSE" } }).exec(),
    () => Position.findOneAndUpdate({ _id: "position-1" }, { $unset: { userId: 1 } }).exec(),
    () => Position.findByIdAndUpdate("position-1", { $set: { symbol: "TCS" } }).exec(),
    () => Position.updateOne({ _id: "position-1" }, [{ $set: { userId: "auth-user-2" } }]).exec(),
  ];

  for (const runUpdate of identityUpdateQueries) {
    await assert.rejects(runUpdate(), /Position identity fields are immutable|Pipeline updates are not supported/i);
  }
});

test("Position replacement updates are rejected", async () => {
  await assert.rejects(
    Position.replaceOne({ _id: "position-1" }, {
      userId: "auth-user-2",
      exchange: "BSE",
      symbol: "TCS",
      quantity: 1,
      costBasisPaise: 100,
    }).exec(),
    /Replacement updates are not supported for Position documents/,
  );
  await assert.rejects(
    Position.findOneAndReplace({ _id: "position-1" }, {
      userId: "auth-user-2",
      exchange: "BSE",
      symbol: "TCS",
      quantity: 1,
      costBasisPaise: 100,
    }).exec(),
    /Replacement updates are not supported for Position documents/,
  );
});

test("position rejects unsupported exchanges", () => {
  assert.ok(positionErrors({ exchange: "NYSE" }).exchange);
});

test("position rejects invalid symbols and normalizes valid symbols", () => {
  assert.ok(positionErrors({ symbol: "RELIANCE/USER" }).symbol);

  const position = new Position({
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "  reliance  ",
    quantity: 5,
    costBasisPaise: 1_250_000,
  });

  assert.equal(position.symbol, "RELIANCE");
  assert.equal(position.validateSync(), undefined);
});

test("trade validates fill sequence, execution price, and exact safe gross value", () => {
  assert.equal(new Trade({
    userId: "auth-user-1",
    orderId: "507f1f77bcf86cd799439011",
    fillSequence: 1,
    exchange: "BSE",
    symbol: "500325",
    side: "SELL",
    quantity: 2,
    executionPricePaise: 25_000,
    grossValuePaise: 50_000,
    ...VALID_TRADE_PROVENANCE,
    executedAt: new Date("2026-01-02T03:04:05.000Z"),
  }).validateSync(), undefined);

  for (const fillSequence of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(
      tradeErrors({ fillSequence }).fillSequence,
      `fillSequence ${String(fillSequence)} should be invalid`,
    );
  }

  for (const executionPricePaise of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(
      tradeErrors({ executionPricePaise }).executionPricePaise,
      `execution price ${String(executionPricePaise)} should be invalid`,
    );
  }

  assert.ok(tradeErrors({ grossValuePaise: 49_999 }).grossValuePaise);
  assert.ok(tradeErrors({ grossValuePaise: 0 }).grossValuePaise);
  assert.ok(tradeErrors({ grossValuePaise: 1.5 }).grossValuePaise);
  assert.ok(tradeErrors({ grossValuePaise: Number.MAX_SAFE_INTEGER + 1 }).grossValuePaise);
  assert.ok(
    tradeErrors({
      quantity: 2,
      executionPricePaise: Number.MAX_SAFE_INTEGER,
      grossValuePaise: Number.MAX_SAFE_INTEGER,
    }).grossValuePaise,
  );
});

test("trade requires a non-blank user ID and a valid ObjectId order reference", () => {
  for (const userId of [undefined, " \t "]) {
    assert.ok(tradeErrors({ userId }).userId);
  }

  for (const orderId of [undefined, "", "not-an-object-id"]) {
    assert.ok(tradeErrors({ orderId }).orderId);
  }
});

test("trade validates and normalizes its exchange, symbol, and side", () => {
  for (const values of [
    { exchange: "NYSE" },
    { symbol: "RELIANCE/USER" },
    { side: "SHORT" },
  ]) {
    const errors = tradeErrors(values);
    const field = Object.keys(values)[0]!;
    assert.ok(errors[field], JSON.stringify(values));
  }

  const trade = new Trade({
    userId: "auth-user-1",
    orderId: "507f1f77bcf86cd799439011",
    fillSequence: 1,
    exchange: " bse ",
    symbol: " reliance ",
    side: "BUY",
    quantity: 1,
    executionPricePaise: 25_000,
    grossValuePaise: 25_000,
    ...VALID_TRADE_PROVENANCE,
    executedAt: new Date("2026-01-02T03:04:05.000Z"),
  });

  assert.equal(trade.exchange, "BSE");
  assert.equal(trade.symbol, "RELIANCE");
  assert.equal(trade.validateSync(), undefined);
});

test("trade requires a positive safe whole-share quantity", () => {
  for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(tradeErrors({ quantity }).quantity, `quantity ${String(quantity)} should be invalid`);
  }
});

test("trade accepts an exact gross value at the safe-integer boundary", () => {
  const trade = new Trade({
    userId: "auth-user-1",
    orderId: "507f1f77bcf86cd799439011",
    fillSequence: 1,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    quantity: 1,
    executionPricePaise: Number.MAX_SAFE_INTEGER,
    grossValuePaise: Number.MAX_SAFE_INTEGER,
    ...VALID_TRADE_PROVENANCE,
    executedAt: new Date("2026-01-02T03:04:05.000Z"),
  });

  assert.equal(trade.validateSync(), undefined);
});

test("trade requires a valid execution timestamp", () => {
  assert.ok(tradeErrors({ executedAt: undefined }).executedAt);
  assert.ok(tradeErrors({ executedAt: "not-a-date" }).executedAt);
  assert.ok(tradeErrors({ providerAt: new Date("2026-01-02T03:05:00.000Z") }).executedAt);
  assert.ok(tradeErrors({ dataMode: "delayed" }).dataMode);
});

test("trading models declare timestamps and the required indexes", () => {
  assert.equal(OrderSchema.options.timestamps, true);
  assert.equal(PositionSchema.options.timestamps, true);
  assert.equal(TradeSchema.options.timestamps, true);

  const orderIndexes = OrderSchema.indexes();
  assert.ok(orderIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ userId: 1, createdAt: -1 }) &&
    options.name === "idx_orders_user_createdAt",
  ));
  assert.ok(orderIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ idempotencyRecordId: 1 }) &&
    options.unique === true &&
    options.sparse === true &&
    options.name === "uniq_orders_idempotency_recordId",
  ));
  assert.ok(orderIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ userId: 1, status: 1, createdAt: -1 }) &&
    options.name === "idx_orders_user_status_createdAt",
  ));
  assert.ok(orderIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ userId: 1, exchange: 1, symbol: 1, createdAt: -1, _id: -1 }) &&
    options.name === "idx_orders_history_user_instrument_createdAt_id",
  ));

  const positionIndex = PositionSchema.indexes().find(([, options]) =>
    options.name === "uniq_positions_user_exchange_symbol",
  );
  assert.ok(positionIndex);
  assert.deepEqual(positionIndex[0], { userId: 1, exchange: 1, symbol: 1 });
  assert.equal(positionIndex[1].unique, true);

  const tradeIndexes = TradeSchema.indexes();
  const uniqueTradeIndex = tradeIndexes.find(([, options]) =>
    options.name === "uniq_trades_order_fillSequence",
  );
  assert.ok(uniqueTradeIndex);
  assert.deepEqual(uniqueTradeIndex[0], { orderId: 1, fillSequence: 1 });
  assert.equal(uniqueTradeIndex[1].unique, true);
  assert.ok(tradeIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ userId: 1, executedAt: -1 }) &&
    options.name === "idx_trades_user_executedAt",
  ));
  assert.ok(tradeIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ userId: 1, executedAt: -1, _id: -1 }) &&
    options.name === "idx_trades_history_user_executedAt_id",
  ));
  assert.ok(tradeIndexes.some(([keys, options]) =>
    JSON.stringify(keys) === JSON.stringify({ userId: 1, exchange: 1, symbol: 1, executedAt: -1, _id: -1 }) &&
    options.name === "idx_trades_history_user_instrument_executedAt_id",
  ));
});

test("trade execution fields are immutable", () => {
  for (const field of [
    "userId",
    "orderId",
    "fillSequence",
    "exchange",
    "symbol",
    "side",
    "quantity",
    "executionPricePaise",
    "grossValuePaise",
    "currency",
    "providerId",
    "providerAt",
    "quoteFetchedAt",
    "dataMode",
    "executedAt",
  ]) {
    assert.equal(TradeSchema.path(field).options.immutable, true, field);
  }
});

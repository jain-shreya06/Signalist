import {
  EXCHANGES,
  ORDER_SIDES,
  ORDER_STATUSES,
  type OrderStatus,
} from "./trading.types.js";
import {
  isNonBlankString,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "./trading-validation.js";
import { isOrderFillStateConsistent } from "./order-rules.js";

export type OrderTradeMatchOrder = Readonly<{
  _id?: unknown;
  userId?: unknown;
  exchange?: unknown;
  symbol?: unknown;
  side?: unknown;
}>;

export type OrderTradeMatchTrade = Readonly<{
  orderId?: unknown;
  userId?: unknown;
  exchange?: unknown;
  symbol?: unknown;
  side?: unknown;
}>;

export type TradeOrderMatchError =
  | "invalid_order_id"
  | "invalid_trade_order_id"
  | "order_id_mismatch"
  | "invalid_order_user_id"
  | "invalid_trade_user_id"
  | "user_id_mismatch"
  | "invalid_order_exchange"
  | "invalid_trade_exchange"
  | "exchange_mismatch"
  | "invalid_order_symbol"
  | "invalid_trade_symbol"
  | "symbol_mismatch"
  | "invalid_order_side"
  | "invalid_trade_side"
  | "side_mismatch";

export type TradeOrderMatchResult =
  | { success: true }
  | { success: false; error: TradeOrderMatchError };

export type AggregateFillStateInput = Readonly<{
  orderedQuantity: number;
  aggregateFilledQuantity: number;
  recordedFilledQuantity: number;
  status: OrderStatus;
}>;

export type AggregateFillStateError =
  | "invalid_status"
  | "invalid_ordered_quantity"
  | "invalid_aggregate_filled_quantity"
  | "invalid_recorded_filled_quantity"
  | "aggregate_exceeds_ordered_quantity"
  | "recorded_filled_quantity_exceeds_ordered_quantity"
  | "aggregate_recorded_quantity_mismatch"
  | "inconsistent_status_fill_state";

export type AggregateFillStateResult =
  | { success: true }
  | { success: false; error: AggregateFillStateError };

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

function normalizeObjectId(value: unknown): string | undefined {
  let identifier: unknown;

  if (typeof value === "string") {
    identifier = value;
  } else if (typeof value === "object" && value !== null) {
    try {
      const toHexString = Reflect.get(value, "toHexString");
      if (typeof toHexString !== "function") return undefined;
      identifier = toHexString.call(value);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }

  return typeof identifier === "string" && OBJECT_ID_PATTERN.test(identifier)
    ? identifier.toLowerCase()
    : undefined;
}

function isExchange(value: unknown): boolean {
  return EXCHANGES.some((exchange) => exchange === value);
}

function isOrderSide(value: unknown): boolean {
  return ORDER_SIDES.some((side) => side === value);
}

function isOrderStatus(value: unknown): value is OrderStatus {
  return ORDER_STATUSES.some((status) => status === value);
}

function normalizedStockSymbol(value: unknown): string | undefined {
  const normalized = normalizeTradingIdentifier(value);
  return isStockSymbol(normalized) ? normalized : undefined;
}

export function validateTradeMatchesOrder(
  order: OrderTradeMatchOrder,
  trade: OrderTradeMatchTrade,
): TradeOrderMatchResult {
  const orderId = normalizeObjectId(order._id);
  if (orderId === undefined) return { success: false, error: "invalid_order_id" };

  const tradeOrderId = normalizeObjectId(trade.orderId);
  if (tradeOrderId === undefined) {
    return { success: false, error: "invalid_trade_order_id" };
  }
  if (orderId !== tradeOrderId) {
    return { success: false, error: "order_id_mismatch" };
  }

  if (!isNonBlankString(order.userId)) {
    return { success: false, error: "invalid_order_user_id" };
  }
  if (!isNonBlankString(trade.userId)) {
    return { success: false, error: "invalid_trade_user_id" };
  }
  if (order.userId !== trade.userId) {
    return { success: false, error: "user_id_mismatch" };
  }

  if (!isExchange(order.exchange)) {
    return { success: false, error: "invalid_order_exchange" };
  }
  if (!isExchange(trade.exchange)) {
    return { success: false, error: "invalid_trade_exchange" };
  }
  if (order.exchange !== trade.exchange) {
    return { success: false, error: "exchange_mismatch" };
  }

  const orderSymbol = normalizedStockSymbol(order.symbol);
  if (orderSymbol === undefined) {
    return { success: false, error: "invalid_order_symbol" };
  }
  const tradeSymbol = normalizedStockSymbol(trade.symbol);
  if (tradeSymbol === undefined) {
    return { success: false, error: "invalid_trade_symbol" };
  }
  if (orderSymbol !== tradeSymbol) {
    return { success: false, error: "symbol_mismatch" };
  }

  if (!isOrderSide(order.side)) {
    return { success: false, error: "invalid_order_side" };
  }
  if (!isOrderSide(trade.side)) {
    return { success: false, error: "invalid_trade_side" };
  }
  if (order.side !== trade.side) {
    return { success: false, error: "side_mismatch" };
  }

  return { success: true };
}

export function validateAggregateFillState(
  input: AggregateFillStateInput,
): AggregateFillStateResult {
  const {
    orderedQuantity,
    aggregateFilledQuantity,
    recordedFilledQuantity,
    status,
  } = input;

  if (!isOrderStatus(status)) {
    return { success: false, error: "invalid_status" };
  }
  if (!isPositiveSafeInteger(orderedQuantity)) {
    return { success: false, error: "invalid_ordered_quantity" };
  }
  if (!isNonNegativeSafeInteger(aggregateFilledQuantity)) {
    return { success: false, error: "invalid_aggregate_filled_quantity" };
  }
  if (!isNonNegativeSafeInteger(recordedFilledQuantity)) {
    return { success: false, error: "invalid_recorded_filled_quantity" };
  }
  if (aggregateFilledQuantity > orderedQuantity) {
    return { success: false, error: "aggregate_exceeds_ordered_quantity" };
  }
  if (recordedFilledQuantity > orderedQuantity) {
    return {
      success: false,
      error: "recorded_filled_quantity_exceeds_ordered_quantity",
    };
  }
  if (aggregateFilledQuantity !== recordedFilledQuantity) {
    return { success: false, error: "aggregate_recorded_quantity_mismatch" };
  }
  if (!isOrderFillStateConsistent(status, aggregateFilledQuantity, orderedQuantity)) {
    return { success: false, error: "inconsistent_status_fill_state" };
  }

  return { success: true };
}

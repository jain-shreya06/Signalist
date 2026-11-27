import {
  EXCHANGES,
  ORDER_SIDES,
  type Exchange,
  type OrderSide,
  type ValidatedMarketOrderRequest,
} from "./trading.types.js";
import {
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "./trading-validation.js";

const REQUIRED_FIELDS = ["exchange", "symbol", "side", "orderType", "quantity"] as const;
const ALLOWED_FIELDS = new Set<string>(REQUIRED_FIELDS);

export type MarketOrderRequestValidationErrorCode =
  | "invalid_request_shape"
  | "missing_required_field"
  | "unexpected_field"
  | "unsupported_exchange"
  | "invalid_symbol"
  | "unsupported_side"
  | "unsupported_order_type"
  | "invalid_quantity"
  | "unsafe_quantity";

export type MarketOrderRequestValidationResult =
  | { success: true; request: ValidatedMarketOrderRequest }
  | { success: false; error: MarketOrderRequestValidationErrorCode; field?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Authoritative boundary for both strict request shape and canonical business-field validation.
 * Future HTTP handlers should map these safe errors, not duplicate or bypass this validation.
 */
export function validateMarketOrderRequest(value: unknown): MarketOrderRequestValidationResult {
  if (!isRecord(value)) return { success: false, error: "invalid_request_shape" };

  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return { success: false, error: "invalid_request_shape" };
    if (!ALLOWED_FIELDS.has(key)) {
      return { success: false, error: "unexpected_field", field: key };
    }
  }

  for (const field of REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      return { success: false, error: "missing_required_field", field };
    }
  }

  const exchange = normalizeTradingIdentifier(value.exchange);
  if (typeof exchange !== "string" || !EXCHANGES.includes(exchange as Exchange)) {
    return { success: false, error: "unsupported_exchange", field: "exchange" };
  }

  const symbol = normalizeTradingIdentifier(value.symbol);
  if (!isStockSymbol(symbol)) {
    return { success: false, error: "invalid_symbol", field: "symbol" };
  }

  const side = normalizeTradingIdentifier(value.side);
  if (typeof side !== "string" || !ORDER_SIDES.includes(side as OrderSide)) {
    return { success: false, error: "unsupported_side", field: "side" };
  }

  const orderType = normalizeTradingIdentifier(value.orderType);
  if (orderType !== "MARKET") {
    return { success: false, error: "unsupported_order_type", field: "orderType" };
  }

  const quantity = value.quantity;
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0) {
    return { success: false, error: "invalid_quantity", field: "quantity" };
  }
  if (!isPositiveSafeInteger(quantity)) {
    return { success: false, error: "unsafe_quantity", field: "quantity" };
  }

  return {
    success: true,
    request: Object.freeze({
      exchange: exchange as Exchange,
      symbol,
      side: side as OrderSide,
      orderType: "MARKET",
      quantity,
    }),
  };
}
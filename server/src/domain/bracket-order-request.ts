import { validateInstrumentIdentity } from "./market-data/market-data.validation.js";
import { calculateLimitOrderNotionalPaise } from "./limit-order-request.js";
import { calculateStopLossNotionalPaise } from "./stop-loss-order-request.js";
import { isPositiveSafeInteger } from "./trading-validation.js";

const REQUIRED_FIELDS = [
  "exchange",
  "symbol",
  "side",
  "orderType",
  "quantity",
  "entryLimitPricePaise",
  "takeProfitPricePaise",
  "stopPricePaise",
] as const;
const ALLOWED_FIELDS = new Set<string>([...REQUIRED_FIELDS, "expiresAt"]);

export type ValidatedBracketOrderRequest = Readonly<{
  exchange: "NSE" | "BSE";
  symbol: string;
  side: "BUY";
  orderType: "BRACKET";
  quantity: number;
  entryLimitPricePaise: number;
  takeProfitPricePaise: number;
  stopPricePaise: number;
  expiresAt?: Date;
}>;

export type BracketOrderRequestError =
  | "invalid_request_shape"
  | "missing_required_field"
  | "unexpected_field"
  | "invalid_instrument"
  | "unsupported_side"
  | "unsupported_order_type"
  | "invalid_quantity"
  | "invalid_entry_price"
  | "invalid_take_profit_price"
  | "invalid_stop_price"
  | "unsafe_order_value"
  | "invalid_price_relationship"
  | "invalid_expiry"
  | "expiry_not_future";

export type BracketOrderRequestValidationResult =
  | { success: true; request: ValidatedBracketOrderRequest }
  | { success: false; error: BracketOrderRequestError; field?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function validateBracketOrderRequest(
  value: unknown,
  now: Date = new Date(),
): BracketOrderRequestValidationResult {
  if (!isRecord(value)) return { success: false, error: "invalid_request_shape" };
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return { success: false, error: "invalid_request_shape" };
    if (!ALLOWED_FIELDS.has(key)) return { success: false, error: "unexpected_field", field: key };
  }
  for (const field of REQUIRED_FIELDS) {
    if (!Object.hasOwn(value, field)) return { success: false, error: "missing_required_field", field };
  }

  const instrument = validateInstrumentIdentity(value);
  if (!instrument.success) return { success: false, error: "invalid_instrument", field: "exchange" };
  if (value.side !== "BUY") return { success: false, error: "unsupported_side", field: "side" };
  if (value.orderType !== "BRACKET") return { success: false, error: "unsupported_order_type", field: "orderType" };
  if (typeof value.quantity !== "number" || !Number.isSafeInteger(value.quantity) || value.quantity <= 0) {
    return { success: false, error: "invalid_quantity", field: "quantity" };
  }
  if (!isPositiveSafeInteger(value.entryLimitPricePaise)) {
    return { success: false, error: "invalid_entry_price", field: "entryLimitPricePaise" };
  }
  if (!isPositiveSafeInteger(value.takeProfitPricePaise)) {
    return { success: false, error: "invalid_take_profit_price", field: "takeProfitPricePaise" };
  }
  if (!isPositiveSafeInteger(value.stopPricePaise)) {
    return { success: false, error: "invalid_stop_price", field: "stopPricePaise" };
  }
  if (
    calculateLimitOrderNotionalPaise(value.quantity, value.entryLimitPricePaise) === null ||
    calculateLimitOrderNotionalPaise(value.quantity, value.takeProfitPricePaise) === null ||
    calculateStopLossNotionalPaise(value.quantity, value.stopPricePaise) === null
  ) return { success: false, error: "unsafe_order_value", field: "quantity" };
  if (value.stopPricePaise >= value.entryLimitPricePaise || value.takeProfitPricePaise <= value.entryLimitPricePaise) {
    return { success: false, error: "invalid_price_relationship" };
  }

  let expiresAt: Date | undefined;
  if (Object.hasOwn(value, "expiresAt")) {
    const rawExpiry = value.expiresAt;
    if (typeof rawExpiry !== "string" && !(rawExpiry instanceof Date)) {
      return { success: false, error: "invalid_expiry", field: "expiresAt" };
    }
    const validation = validateExpiry(rawExpiry, now);
    if (!validation.success) return validation;
    expiresAt = validation.expiresAt;
  }

  return {
    success: true,
    request: Object.freeze({
      exchange: instrument.instrument.exchange,
      symbol: instrument.instrument.symbol,
      side: "BUY",
      orderType: "BRACKET",
      quantity: value.quantity,
      entryLimitPricePaise: value.entryLimitPricePaise,
      takeProfitPricePaise: value.takeProfitPricePaise,
      stopPricePaise: value.stopPricePaise,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }),
  };
}

function validateExpiry(
  value: string | Date,
  now: Date,
): { success: true; expiresAt: Date } | { success: false; error: "invalid_expiry" | "expiry_not_future"; field: string } {
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isSafeInteger(parsed.getTime()) || (typeof value === "string" && parsed.toISOString() !== value)) {
    return { success: false, error: "invalid_expiry", field: "expiresAt" };
  }
  if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime()) || parsed.getTime() <= now.getTime()) {
    return { success: false, error: "expiry_not_future", field: "expiresAt" };
  }
  return { success: true, expiresAt: parsed };
}
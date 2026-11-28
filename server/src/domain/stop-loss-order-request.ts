import { validateInstrumentIdentity } from "./market-data/market-data.validation.js";
import type { OrderSide } from "./trading.types.js";
import { isPositiveSafeInteger } from "./trading-validation.js";

const REQUIRED_FIELDS = ["exchange", "symbol", "side", "orderType", "quantity", "stopPricePaise"] as const;
const ALLOWED_FIELDS = new Set<string>([...REQUIRED_FIELDS, "expiresAt"]);
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type ValidatedStopLossOrderRequest = Readonly<{
  exchange: "NSE" | "BSE";
  symbol: string;
  side: "SELL";
  orderType: "STOP_LOSS";
  quantity: number;
  stopPricePaise: number;
  expiresAt?: Date;
}>;

export type StopLossOrderRequestError =
  | "invalid_request_shape"
  | "missing_required_field"
  | "unexpected_field"
  | "invalid_instrument"
  | "unsupported_side"
  | "unsupported_order_type"
  | "invalid_quantity"
  | "unsafe_quantity"
  | "invalid_stop_price"
  | "unsafe_order_value"
  | "invalid_expiry"
  | "expiry_not_future";

export type StopLossOrderRequestValidationResult =
  | { success: true; request: ValidatedStopLossOrderRequest }
  | { success: false; error: StopLossOrderRequestError; field?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function calculateStopLossNotionalPaise(quantity: number, stopPricePaise: number): number | null {
  if (!isPositiveSafeInteger(quantity) || !isPositiveSafeInteger(stopPricePaise)) return null;
  const notional = BigInt(quantity) * BigInt(stopPricePaise);
  return notional <= MAX_SAFE_INTEGER_BIGINT ? Number(notional) : null;
}

export function validateStopLossOrderRequest(
  value: unknown,
  now: Date = new Date(),
): StopLossOrderRequestValidationResult {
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
  if (value.side !== "SELL") return { success: false, error: "unsupported_side", field: "side" };
  if (value.orderType !== "STOP_LOSS") return { success: false, error: "unsupported_order_type", field: "orderType" };
  if (typeof value.quantity !== "number" || !Number.isInteger(value.quantity) || value.quantity <= 0) {
    return { success: false, error: "invalid_quantity", field: "quantity" };
  }
  if (!isPositiveSafeInteger(value.quantity)) return { success: false, error: "unsafe_quantity", field: "quantity" };
  if (!isPositiveSafeInteger(value.stopPricePaise)) {
    return { success: false, error: "invalid_stop_price", field: "stopPricePaise" };
  }
  if (calculateStopLossNotionalPaise(value.quantity, value.stopPricePaise) === null) {
    return { success: false, error: "unsafe_order_value", field: "quantity" };
  }

  let expiresAt: Date | undefined;
  if (Object.hasOwn(value, "expiresAt")) {
    const rawExpiry = value.expiresAt;
    if (typeof rawExpiry !== "string" && !(rawExpiry instanceof Date)) {
      return { success: false, error: "invalid_expiry", field: "expiresAt" };
    }
    if (typeof rawExpiry === "string" && !ISO_UTC_TIMESTAMP.test(rawExpiry)) {
      return { success: false, error: "invalid_expiry", field: "expiresAt" };
    }
    const parsedExpiry = rawExpiry instanceof Date ? new Date(rawExpiry.getTime()) : new Date(rawExpiry);
    if (!Number.isSafeInteger(parsedExpiry.getTime()) || (typeof rawExpiry === "string" && parsedExpiry.toISOString() !== rawExpiry)) {
      return { success: false, error: "invalid_expiry", field: "expiresAt" };
    }
    if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime()) || parsedExpiry.getTime() <= now.getTime()) {
      return { success: false, error: "expiry_not_future", field: "expiresAt" };
    }
    expiresAt = parsedExpiry;
  }

  return {
    success: true,
    request: Object.freeze({
      exchange: instrument.instrument.exchange,
      symbol: instrument.instrument.symbol,
      side: "SELL",
      orderType: "STOP_LOSS",
      quantity: value.quantity,
      stopPricePaise: value.stopPricePaise,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }),
  };
}

export function isStopLossTriggerSatisfied(
  side: OrderSide,
  observedPricePaise: number,
  stopPricePaise: number,
): boolean {
  if (!isPositiveSafeInteger(observedPricePaise) || !isPositiveSafeInteger(stopPricePaise)) return false;
  if (side === "SELL") return observedPricePaise <= stopPricePaise;
  if (side === "BUY") return observedPricePaise >= stopPricePaise;
  return false;
}
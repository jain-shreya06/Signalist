import { EXCHANGES, type Exchange } from "./trading.types.js";
import {
  isNonBlankString,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "./trading-validation.js";

export type SellAvailabilityPosition = Readonly<{
  userId?: unknown;
  exchange?: unknown;
  symbol?: unknown;
  quantity?: unknown;
  reservedQuantity?: unknown;
}>;

export type SellAvailabilityInput = Readonly<{
  userId?: unknown;
  exchange?: unknown;
  symbol?: unknown;
  sellQuantity?: unknown;
  position?: SellAvailabilityPosition | null;
}>;

export type SellAvailabilityError =
  | "invalid_user_id"
  | "invalid_exchange"
  | "invalid_symbol"
  | "invalid_sell_quantity"
  | "position_not_found"
  | "invalid_position_user_id"
  | "position_user_mismatch"
  | "invalid_position_exchange"
  | "position_exchange_mismatch"
  | "invalid_position_symbol"
  | "position_symbol_mismatch"
  | "invalid_position_quantity"
  | "invalid_reserved_quantity"
  | "insufficient_position_quantity";

export type SellAvailabilityResult =
  | {
      success: true;
      remainingQuantity: number;
      positionMustBeDeleted: boolean;
    }
  | { success: false; error: SellAvailabilityError };

function normalizedExchange(value: unknown): Exchange | undefined {
  const normalized = normalizeTradingIdentifier(value);
  return EXCHANGES.find((exchange) => exchange === normalized);
}

function normalizedStockSymbol(value: unknown): string | undefined {
  const normalized = normalizeTradingIdentifier(value);
  return isStockSymbol(normalized) ? normalized : undefined;
}

export function validateSellAvailability(
  input: SellAvailabilityInput,
): SellAvailabilityResult {
  if (!isNonBlankString(input.userId)) {
    return { success: false, error: "invalid_user_id" };
  }

  const exchange = normalizedExchange(input.exchange);
  if (exchange === undefined) {
    return { success: false, error: "invalid_exchange" };
  }

  const symbol = normalizedStockSymbol(input.symbol);
  if (symbol === undefined) {
    return { success: false, error: "invalid_symbol" };
  }

  if (!isPositiveSafeInteger(input.sellQuantity)) {
    return { success: false, error: "invalid_sell_quantity" };
  }

  const position = input.position;
  if (position == null) {
    return { success: false, error: "position_not_found" };
  }

  if (!isNonBlankString(position.userId)) {
    return { success: false, error: "invalid_position_user_id" };
  }
  if (position.userId !== input.userId) {
    return { success: false, error: "position_user_mismatch" };
  }

  const positionExchange = normalizedExchange(position.exchange);
  if (positionExchange === undefined) {
    return { success: false, error: "invalid_position_exchange" };
  }
  if (positionExchange !== exchange) {
    return { success: false, error: "position_exchange_mismatch" };
  }

  const positionSymbol = normalizedStockSymbol(position.symbol);
  if (positionSymbol === undefined) {
    return { success: false, error: "invalid_position_symbol" };
  }
  if (positionSymbol !== symbol) {
    return { success: false, error: "position_symbol_mismatch" };
  }

  if (!isPositiveSafeInteger(position.quantity)) {
    return { success: false, error: "invalid_position_quantity" };
  }
  const reservedQuantity = position.reservedQuantity === undefined ? 0 : position.reservedQuantity;
  if (
    typeof reservedQuantity !== "number" || !Number.isSafeInteger(reservedQuantity) ||
    reservedQuantity < 0 || reservedQuantity > position.quantity
  ) return { success: false, error: "invalid_reserved_quantity" };
  if (input.sellQuantity > position.quantity - reservedQuantity) {
    return { success: false, error: "insufficient_position_quantity" };
  }

  const remainingQuantity = position.quantity - input.sellQuantity;
  return {
    success: true,
    remainingQuantity,
    positionMustBeDeleted: remainingQuantity === 0,
  };
}

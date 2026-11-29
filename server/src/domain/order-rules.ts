import {
  ORDER_STATUSES,
  type OrderStatus,
} from "./trading.types.js";
import {
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
} from "./trading-validation.js";

const ALLOWED_NEXT_STATUSES: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PENDING: ["PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED", "RECONCILIATION_REQUIRED"],
  PARTIALLY_FILLED: ["PARTIALLY_FILLED", "FILLED", "CANCELLED"],
  FILLED: [],
  CANCELLED: [],
  REJECTED: [],
  EXPIRED: [],
  RECONCILIATION_REQUIRED: [],
};

export type OrderTransitionInput = {
  currentStatus: OrderStatus;
  nextStatus: OrderStatus;
  orderedQuantity: number;
  currentFilledQuantity: number;
  nextFilledQuantity: number;
};

export type OrderTransitionError =
  | "invalid_status"
  | "invalid_ordered_quantity"
  | "invalid_filled_quantity"
  | "inconsistent_current_state"
  | "inconsistent_proposed_state"
  | "fill_quantity_decreased"
  | "invalid_transition"
  | "partial_fill_must_increase"
  | "partial_cancel_must_preserve_filled_quantity";

export type OrderTransitionResult =
  | { success: true }
  | { success: false; error: OrderTransitionError };

function isOrderStatus(value: unknown): value is OrderStatus {
  return ORDER_STATUSES.some((status) => status === value);
}

export function isOrderFillStateConsistent(
  status: unknown,
  filledQuantity: unknown,
  orderedQuantity: unknown,
): boolean {
  if (
    !isOrderStatus(status) ||
    !isPositiveSafeInteger(orderedQuantity) ||
    !isNonNegativeSafeInteger(filledQuantity) ||
    filledQuantity > orderedQuantity
  ) return false;

  switch (status) {
    case "PENDING":
    case "REJECTED":
    case "EXPIRED":
    case "RECONCILIATION_REQUIRED":
      return filledQuantity === 0;
    case "PARTIALLY_FILLED":
      return filledQuantity > 0 && filledQuantity < orderedQuantity;
    case "FILLED":
      return filledQuantity === orderedQuantity;
    case "CANCELLED":
      return filledQuantity < orderedQuantity;
    default:
      return false;
  }
}

export function validateOrderTransition(
  input: OrderTransitionInput,
): OrderTransitionResult {
  const {
    currentStatus,
    nextStatus,
    orderedQuantity,
    currentFilledQuantity,
    nextFilledQuantity,
  } = input;

  if (!isOrderStatus(currentStatus) || !isOrderStatus(nextStatus)) {
    return { success: false, error: "invalid_status" };
  }
  if (!isPositiveSafeInteger(orderedQuantity)) {
    return { success: false, error: "invalid_ordered_quantity" };
  }
  if (
    !isNonNegativeSafeInteger(currentFilledQuantity) ||
    currentFilledQuantity > orderedQuantity ||
    !isNonNegativeSafeInteger(nextFilledQuantity) ||
    nextFilledQuantity > orderedQuantity
  ) {
    return { success: false, error: "invalid_filled_quantity" };
  }
  if (!isOrderFillStateConsistent(currentStatus, currentFilledQuantity, orderedQuantity)) {
    return { success: false, error: "inconsistent_current_state" };
  }
  if (!isOrderFillStateConsistent(nextStatus, nextFilledQuantity, orderedQuantity)) {
    return { success: false, error: "inconsistent_proposed_state" };
  }
  if (nextFilledQuantity < currentFilledQuantity) {
    return { success: false, error: "fill_quantity_decreased" };
  }
  if (!ALLOWED_NEXT_STATUSES[currentStatus].includes(nextStatus)) {
    return { success: false, error: "invalid_transition" };
  }
  if (
    currentStatus === "PARTIALLY_FILLED" &&
    nextStatus === "PARTIALLY_FILLED" &&
    nextFilledQuantity === currentFilledQuantity
  ) {
    return { success: false, error: "partial_fill_must_increase" };
  }
  if (
    currentStatus === "PARTIALLY_FILLED" &&
    nextStatus === "CANCELLED" &&
    nextFilledQuantity !== currentFilledQuantity
  ) {
    return { success: false, error: "partial_cancel_must_preserve_filled_quantity" };
  }

  return { success: true };
}

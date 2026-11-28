import type { Order, OrderStatus } from "./trading.types.js";
import { calculateLimitOrderNotionalPaise } from "./limit-order-request.js";

export type LimitOrderTransitionError = "invalid_transition" | "invalid_expiry";

export function validatePendingOrderTransition(
  current: Pick<Order, "orderType" | "status" | "quantity" | "filledQuantity" | "expiresAt">,
  nextStatus: OrderStatus,
  now: Date,
): { success: true } | { success: false; error: LimitOrderTransitionError } {
  if (
    (current.orderType !== "LIMIT" && current.orderType !== "STOP_LOSS") ||
    current.status !== "PENDING" || current.filledQuantity !== 0 ||
    (nextStatus !== "CANCELLED" && nextStatus !== "EXPIRED")
  ) return { success: false, error: "invalid_transition" };
  if (nextStatus === "EXPIRED") {
    if (!(current.expiresAt instanceof Date) || !Number.isSafeInteger(current.expiresAt.getTime()) ||
      !(now instanceof Date) || !Number.isSafeInteger(now.getTime()) || current.expiresAt.getTime() > now.getTime()) {
      return { success: false, error: "invalid_expiry" };
    }
  }
  return { success: true };
}

export const validateLimitOrderTransition = validatePendingOrderTransition;

export function calculateLimitOrderReservation(
  order: Pick<Order, "side" | "quantity" | "limitPricePaise">,
): { kind: "cash"; amountPaise: number } | { kind: "shares"; quantity: number } | null {
  if (order.side === "BUY") {
    if (order.limitPricePaise === undefined) return null;
    const amountPaise = calculateLimitOrderNotionalPaise(order.quantity, order.limitPricePaise);
    return amountPaise === null ? null : { kind: "cash", amountPaise };
  }
  if (order.side !== "SELL") return null;
  return Number.isSafeInteger(order.quantity) && order.quantity > 0
    ? { kind: "shares", quantity: order.quantity }
    : null;
}
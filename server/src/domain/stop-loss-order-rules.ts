import type { Order } from "./trading.types.js";

export function calculateStopLossReservation(
  order: Pick<Order, "side" | "quantity">,
): { kind: "shares"; quantity: number } | null {
  return order.side === "SELL" && Number.isSafeInteger(order.quantity) && order.quantity > 0
    ? { kind: "shares", quantity: order.quantity }
    : null;
}
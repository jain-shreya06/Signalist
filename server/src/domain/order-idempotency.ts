import { createHash } from "node:crypto";
import { validateMarketOrderRequest } from "./market-order-request.js";

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
export const IDEMPOTENCY_KEY_MIN_LENGTH = 16;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~-]+$/;

export function isValidIdempotencyKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= IDEMPOTENCY_KEY_MIN_LENGTH &&
    value.length <= IDEMPOTENCY_KEY_MAX_LENGTH &&
    IDEMPOTENCY_KEY_PATTERN.test(value)
  );
}

/** Hashes only authenticated identity and the canonical 10B order request. */
export function createMarketOrderRequestFingerprint(userId: string, request: unknown): string {
  if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
    throw new TypeError("A valid authenticated user ID is required.");
  }

  const validation = validateMarketOrderRequest(request);
  if (!validation.success) throw new TypeError("A validated market-order request is required.");

  const canonicalRequest = {
    version: 1,
    userId,
    exchange: validation.request.exchange,
    symbol: validation.request.symbol,
    side: validation.request.side,
    orderType: validation.request.orderType,
    quantity: validation.request.quantity,
  };

  return createHash("sha256")
    .update(JSON.stringify(canonicalRequest), "utf8")
    .digest("hex");
}
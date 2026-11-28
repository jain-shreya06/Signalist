import { createHash } from "node:crypto";
import { validateMarketOrderRequest } from "./market-order-request.js";
import { validateLimitOrderRequest } from "./limit-order-request.js";
import { validateStopLossOrderRequest } from "./stop-loss-order-request.js";
import { validateBracketOrderRequest } from "./bracket-order-request.js";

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

/** Hashes authenticated ownership and canonical order-request fields. */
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

export function createLimitOrderRequestFingerprint(userId: string, request: unknown): string {
  if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
    throw new TypeError("A valid authenticated user ID is required.");
  }
  const validation = validateLimitOrderRequest(request, new Date(0));
  if (!validation.success) throw new TypeError("A validated limit-order request is required.");
  const canonicalRequest = {
    version: 1,
    userId,
    exchange: validation.request.exchange,
    symbol: validation.request.symbol,
    side: validation.request.side,
    orderType: validation.request.orderType,
    quantity: validation.request.quantity,
    limitPricePaise: validation.request.limitPricePaise,
    expiresAt: validation.request.expiresAt?.toISOString() ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonicalRequest), "utf8").digest("hex");
}

export function createStopLossOrderRequestFingerprint(userId: string, request: unknown): string {
  if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
    throw new TypeError("A valid authenticated user ID is required.");
  }
  const validation = validateStopLossOrderRequest(request, new Date(0));
  if (!validation.success) throw new TypeError("A validated stop-loss order request is required.");
  const canonicalRequest = {
    version: 1,
    userId,
    exchange: validation.request.exchange,
    symbol: validation.request.symbol,
    side: validation.request.side,
    orderType: validation.request.orderType,
    quantity: validation.request.quantity,
    stopPricePaise: validation.request.stopPricePaise,
    expiresAt: validation.request.expiresAt?.toISOString() ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonicalRequest), "utf8").digest("hex");
}

export function createBracketOrderRequestFingerprint(userId: string, request: unknown): string {
  if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
    throw new TypeError("A valid authenticated user ID is required.");
  }
  const validation = validateBracketOrderRequest(request, new Date(0));
  if (!validation.success) throw new TypeError("A validated bracket-order request is required.");
  const canonicalRequest = {
    version: 1,
    userId,
    exchange: validation.request.exchange,
    symbol: validation.request.symbol,
    side: validation.request.side,
    orderType: validation.request.orderType,
    quantity: validation.request.quantity,
    entryLimitPricePaise: validation.request.entryLimitPricePaise,
    takeProfitPricePaise: validation.request.takeProfitPricePaise,
    stopPricePaise: validation.request.stopPricePaise,
    expiresAt: validation.request.expiresAt?.toISOString() ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonicalRequest), "utf8").digest("hex");
}

export function createOrderRequestFingerprint(userId: string, request: unknown): string {
  const bracketValidation = validateBracketOrderRequest(request, new Date(0));
  if (bracketValidation.success) return createBracketOrderRequestFingerprint(userId, bracketValidation.request);
  const limitValidation = validateLimitOrderRequest(request, new Date(0));
  if (limitValidation.success) return createLimitOrderRequestFingerprint(userId, limitValidation.request);
  const stopLossValidation = validateStopLossOrderRequest(request, new Date(0));
  if (stopLossValidation.success) return createStopLossOrderRequestFingerprint(userId, stopLossValidation.request);
  return createMarketOrderRequestFingerprint(userId, request);
}
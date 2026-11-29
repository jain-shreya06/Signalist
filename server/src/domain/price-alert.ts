import { createHash } from "node:crypto";
import { isValidIdempotencyKey } from "./order-idempotency.js";
import {
  DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS,
  normalizeSymbol,
  validateExchange,
  validateInstrumentIdentity,
  validateQuote,
} from "./market-data/market-data.validation.js";
import type { AvailableQuote, InstrumentIdentity, MarketDataPriceEvent } from "./market-data/market-data.types.js";

export const PRICE_ALERT_STATUSES = ["ACTIVE", "TRIGGERED", "DISABLED", "CANCELLED"] as const;
export type PriceAlertStatus = (typeof PRICE_ALERT_STATUSES)[number];
export const PRICE_ALERT_CONDITIONS = ["ABOVE", "BELOW"] as const;
export type PriceAlertCondition = (typeof PRICE_ALERT_CONDITIONS)[number];

export const PRICE_ALERT_LIMITS = Object.freeze({
  maxUserIdLength: 255,
  maxLabelLength: 120,
  defaultPageSize: 20,
  maxPageSize: 100,
  maxOffset: 1_000_000,
});

export type PriceAlertConfiguration = Readonly<{
  instrument: InstrumentIdentity;
  instrumentKey: string;
  condition: PriceAlertCondition;
  thresholdPaise: number;
  label: string | null;
}>;

export type PriceAlert = Readonly<PriceAlertConfiguration & {
  id: string;
  userId: string;
  status: PriceAlertStatus;
  createdAt: Date;
  updatedAt: Date;
  triggeredAt: Date | null;
  triggeredPricePaise: number | null;
}>;

export type PriceAlertListQuery = Readonly<{
  page: number;
  pageSize: number;
  offset: number;
  filters: Readonly<{
    status?: PriceAlertStatus;
    exchange?: InstrumentIdentity["exchange"];
    symbol?: string;
  }>;
}>;

export type PriceAlertConfigurationError =
  | "invalid_request"
  | "invalid_instrument"
  | "invalid_condition"
  | "invalid_threshold"
  | "invalid_label";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) &&
    ["exchange", "symbol", "condition", "thresholdPaise"].every((key) => Object.hasOwn(value, key));
}

function normalizeLabel(value: unknown): { success: true; label: string | null } | { success: false } {
  if (value === undefined) return { success: true, label: null };
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) return { success: false };
  const label = value.trim().replace(/\s+/gu, " ");
  if (!label || label.length > PRICE_ALERT_LIMITS.maxLabelLength) return { success: false };
  return { success: true, label };
}

export function canonicalInstrumentKey(instrument: InstrumentIdentity): string {
  return `${instrument.exchange}:${instrument.symbol}`;
}

export function validatePriceAlertConfiguration(value: unknown):
  | { success: true; configuration: PriceAlertConfiguration }
  | { success: false; error: PriceAlertConfigurationError } {
  if (!isRecord(value) || !hasOnlyKeys(value, ["exchange", "symbol", "condition", "thresholdPaise", "label"])) {
    return { success: false, error: "invalid_request" };
  }
  const identity = validateInstrumentIdentity({ exchange: value.exchange, symbol: value.symbol });
  if (!identity.success) return { success: false, error: "invalid_instrument" };
  if (value.condition !== "ABOVE" && value.condition !== "BELOW") {
    return { success: false, error: "invalid_condition" };
  }
  if (typeof value.thresholdPaise !== "number" || !Number.isSafeInteger(value.thresholdPaise) || value.thresholdPaise <= 0) {
    return { success: false, error: "invalid_threshold" };
  }
  const labelResult = normalizeLabel(value.label);
  if (!labelResult.success) return { success: false, error: "invalid_label" };
  return {
    success: true,
    configuration: {
      instrument: identity.instrument,
      instrumentKey: canonicalInstrumentKey(identity.instrument),
      condition: value.condition,
      thresholdPaise: value.thresholdPaise,
      label: labelResult.label,
    },
  };
}

export function parsePriceAlertListQuery(value: unknown):
  | { success: true; query: PriceAlertListQuery }
  | { success: false; error: string } {
  if (!isRecord(value) || Object.keys(value).some((key) => !["page", "pageSize", "status", "exchange", "symbol"].includes(key))) {
    return { success: false, error: "invalid_query" };
  }

  function parsePositiveInteger(raw: unknown, fallback: number): number | null {
    if (raw === undefined) return fallback;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  const page = parsePositiveInteger(value.page, 1);
  const pageSize = parsePositiveInteger(value.pageSize, PRICE_ALERT_LIMITS.defaultPageSize);
  if (page === null || pageSize === null || pageSize > PRICE_ALERT_LIMITS.maxPageSize) {
    return { success: false, error: "invalid_pagination" };
  }
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset) || offset > PRICE_ALERT_LIMITS.maxOffset) {
    return { success: false, error: "invalid_pagination" };
  }

  let status: PriceAlertStatus | undefined;
  if (value.status !== undefined) {
    if (typeof value.status !== "string" || !PRICE_ALERT_STATUSES.includes(value.status as PriceAlertStatus)) {
      return { success: false, error: "invalid_status" };
    }
    status = value.status as PriceAlertStatus;
  }

  let exchange: InstrumentIdentity["exchange"] | undefined;
  if (value.exchange !== undefined) {
    const parsed = validateExchange(value.exchange);
    if (!parsed.success) return { success: false, error: "invalid_exchange" };
    exchange = parsed.exchange;
  }

  let symbol: string | undefined;
  if (value.symbol !== undefined) {
    const parsed = normalizeSymbol(value.symbol);
    if (!parsed.success) return { success: false, error: "invalid_symbol" };
    symbol = parsed.symbol;
  }

  return {
    success: true,
    query: {
      page,
      pageSize,
      offset,
      filters: {
        ...(status === undefined ? {} : { status }),
        ...(exchange === undefined ? {} : { exchange }),
        ...(symbol === undefined ? {} : { symbol }),
      },
    },
  };
}

export function createPriceAlertRequestFingerprint(userId: string, configuration: PriceAlertConfiguration): string {
  if (typeof userId !== "string" || !userId.trim() || userId.length > PRICE_ALERT_LIMITS.maxUserIdLength) {
    throw new TypeError("A valid authenticated user ID is required.");
  }
  const canonicalRequest = {
    version: 1,
    userId,
    instrumentKey: configuration.instrumentKey,
    condition: configuration.condition,
    thresholdPaise: configuration.thresholdPaise,
    label: configuration.label,
  };
  return createHash("sha256").update(JSON.stringify(canonicalRequest), "utf8").digest("hex");
}

export function isValidPriceAlertIdempotencyKey(value: unknown): value is string {
  return isValidIdempotencyKey(value);
}

export type PriceAlertEvaluation =
  | Readonly<{ kind: "invalid_observation" }>
  | Readonly<{ kind: "stale_observation" }>
  | Readonly<{ kind: "instrument_mismatch" }>
  | Readonly<{ kind: "not_eligible" }>
  | Readonly<{ kind: "condition_not_met" }>
  | Readonly<{ kind: "condition_met"; observedPricePaise: number; observedAt: Date }>;

/** Evaluates a validated normalized quote without changing alert persistence. */
export function evaluatePriceAlert(
  alert: PriceAlert,
  observation: unknown,
  evaluatedAt: Date,
): PriceAlertEvaluation {
  if (alert.status !== "ACTIVE") return { kind: "not_eligible" };
  if (!(evaluatedAt instanceof Date) || !Number.isFinite(evaluatedAt.getTime())) {
    return { kind: "invalid_observation" };
  }
  const validated = validateQuote(observation);
  if (!validated.success || validated.quote.freshness === "unavailable") {
    return { kind: "invalid_observation" };
  }
  const quote = validated.quote as AvailableQuote;
  const ageMs = evaluatedAt.getTime() - quote.providerAt.getTime();
  if (
    quote.freshness !== "fresh" ||
    quote.providerAt.getTime() > evaluatedAt.getTime() ||
    quote.fetchedAt.getTime() > evaluatedAt.getTime() ||
    ageMs < 0 || ageMs > DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS
  ) {
    return { kind: "stale_observation" };
  }
  if (canonicalInstrumentKey(quote) !== alert.instrumentKey) return { kind: "instrument_mismatch" };
  const conditionMet = alert.condition === "ABOVE"
    ? quote.lastTradedPricePaise >= alert.thresholdPaise
    : quote.lastTradedPricePaise <= alert.thresholdPaise;
  return conditionMet
    ? { kind: "condition_met", observedPricePaise: quote.lastTradedPricePaise, observedAt: quote.providerAt }
    : { kind: "condition_not_met" };
}

export function evaluatePriceAlertEvent(
  alert: PriceAlert,
  value: unknown,
  evaluatedAt: Date,
): PriceAlertEvaluation {
  if (alert.status !== "ACTIVE") return { kind: "not_eligible" };
  const validated = validateMarketDataPriceEvent(value);
  if (!validated.success) return { kind: "invalid_observation" };
  const event: MarketDataPriceEvent = validated.event;
  if (event.instrument.exchange !== alert.instrument.exchange || event.instrument.symbol !== alert.instrument.symbol) {
    return { kind: "instrument_mismatch" };
  }
  if (event.dataMode !== "realtime") return { kind: "not_eligible" };
  if (event.providerAt.getTime() < alert.createdAt.getTime()) return { kind: "not_eligible" };
  if (!(evaluatedAt instanceof Date) || !Number.isFinite(evaluatedAt.getTime())) {
    return { kind: "invalid_observation" };
  }
  const ageMs = evaluatedAt.getTime() - event.providerAt.getTime();
  if (
    event.providerAt.getTime() > evaluatedAt.getTime() ||
    event.receivedAt.getTime() > evaluatedAt.getTime() ||
    ageMs < 0 || ageMs > DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS
  ) return { kind: "stale_observation" };
  const conditionMet = alert.condition === "ABOVE"
    ? event.pricePaise >= alert.thresholdPaise
    : event.pricePaise <= alert.thresholdPaise;
  return conditionMet
    ? { kind: "condition_met", observedPricePaise: event.pricePaise, observedAt: event.providerAt }
    : { kind: "condition_not_met" };
}

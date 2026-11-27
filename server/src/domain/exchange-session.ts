import type { Exchange } from "./trading.types.js";

export const INDIAN_EXCHANGE_TIME_ZONE = "Asia/Kolkata" as const;

export type ExchangeSessionKind =
  | "pre_open"
  | "regular_continuous"
  | "post_market"
  | "auction"
  | "special"
  | "closed";

export type ExchangeSessionResolution =
  | Readonly<{ status: "unknown" }>
  | Readonly<{
      status: "known";
      exchange: Exchange;
      timeZone: typeof INDIAN_EXCHANGE_TIME_ZONE;
      tradingDate: string;
      tradingDay: false;
      closureReason: "weekend" | "holiday" | "exceptional_closure";
    }>
  | Readonly<{
      status: "known";
      exchange: Exchange;
      timeZone: typeof INDIAN_EXCHANGE_TIME_ZONE;
      tradingDate: string;
      tradingDay: true;
      regularSession: Readonly<{ opensAt: Date; closesAt: Date }>;
      currentSession: ExchangeSessionKind;
    }>;

export interface ExchangeSessionCalendar {
  /**
   * Resolve a specific instant using authoritative exchange calendar/session data.
   * Normal NSE/BSE regular equity hours are 09:15–15:30 Asia/Kolkata; a verified
   * calendar must account for holidays, exceptional closures, and special sessions.
   */
  resolveSession(
    exchange: Exchange,
    instant: Date,
  ): ExchangeSessionResolution | Promise<ExchangeSessionResolution>;
}

export type SessionEligibilityReason =
  | "session_unknown"
  | "non_trading_day"
  | "market_closed"
  | "session_not_eligible";

export type SessionEligibilityDecision =
  | Readonly<{
      eligible: true;
      session: Readonly<{
        exchange: Exchange;
        timeZone: typeof INDIAN_EXCHANGE_TIME_ZONE;
        tradingDate: string;
        opensAt: Date;
        closesAt: Date;
      }>;
    }>
  | Readonly<{ eligible: false; reason: SessionEligibilityReason }>;

const UNKNOWN_SESSION: SessionEligibilityDecision = Object.freeze({
  eligible: false,
  reason: "session_unknown",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRepresentableDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function isTradingDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateInIndianTimeZone(value: Date): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: INDIAN_EXCHANGE_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(value);
    const part = (type: "year" | "month" | "day") =>
      parts.find((item) => item.type === type)?.value;
    const year = part("year");
    const month = part("month");
    const day = part("day");
    return year && month && day ? `${year}-${month}-${day}` : undefined;
  } catch {
    return undefined;
  }
}

/** Fail-closed calendar for compositions without verified exchange-calendar data. */
export const unavailableExchangeSessionCalendar: ExchangeSessionCalendar = Object.freeze({
  resolveSession: (): ExchangeSessionResolution => ({ status: "unknown" }),
});

/**
 * Validate and evaluate calendar evidence for one instant. The open boundary is
 * inclusive and the close boundary is exclusive. No weekday-only inference is made.
 */
export function evaluateExchangeSessionState(
  exchange: Exchange,
  instant: Date,
  resolution: unknown,
): SessionEligibilityDecision {
  if (!isRepresentableDate(instant) || !isRecord(resolution) || resolution.status !== "known") {
    return UNKNOWN_SESSION;
  }

  if (
    resolution.exchange !== exchange ||
    resolution.timeZone !== INDIAN_EXCHANGE_TIME_ZONE ||
    !isTradingDate(resolution.tradingDate) ||
    dateInIndianTimeZone(instant) !== resolution.tradingDate
  ) return UNKNOWN_SESSION;

  if (resolution.tradingDay === false) {
    return resolution.closureReason === "weekend" ||
      resolution.closureReason === "holiday" ||
      resolution.closureReason === "exceptional_closure"
      ? { eligible: false, reason: "non_trading_day" }
      : UNKNOWN_SESSION;
  }
  if (resolution.tradingDay !== true) return UNKNOWN_SESSION;

  const session = resolution.regularSession;
  if (
    !isRecord(session) ||
    !isRepresentableDate(session.opensAt) ||
    !isRepresentableDate(session.closesAt) ||
    session.opensAt.getTime() >= session.closesAt.getTime() ||
    dateInIndianTimeZone(session.opensAt) !== resolution.tradingDate ||
    dateInIndianTimeZone(session.closesAt) !== resolution.tradingDate
  ) return UNKNOWN_SESSION;

  const sessionKind = resolution.currentSession;
  if (
    sessionKind !== "pre_open" && sessionKind !== "regular_continuous" &&
    sessionKind !== "post_market" && sessionKind !== "auction" &&
    sessionKind !== "special" && sessionKind !== "closed"
  ) return UNKNOWN_SESSION;

  if (sessionKind === "auction" || sessionKind === "special") {
    return { eligible: false, reason: "session_not_eligible" };
  }
  if (
    sessionKind !== "regular_continuous" ||
    instant.getTime() < session.opensAt.getTime() ||
    instant.getTime() >= session.closesAt.getTime()
  ) return { eligible: false, reason: "market_closed" };

  return {
    eligible: true,
    session: Object.freeze({
      exchange,
      timeZone: INDIAN_EXCHANGE_TIME_ZONE,
      tradingDate: resolution.tradingDate,
      opensAt: new Date(session.opensAt.getTime()),
      closesAt: new Date(session.closesAt.getTime()),
    }),
  };
}
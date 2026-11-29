import {
  evaluateExchangeSessionState,
  unavailableExchangeSessionCalendar,
  type ExchangeSessionCalendar,
  type SessionEligibilityDecision,
  type SessionEligibilityReason,
} from "../domain/exchange-session.js";
import { validateMarketOrderRequest } from "../domain/market-order-request.js";
import {
  validateInstrumentIdentity,
  validateQuote,
} from "../domain/market-data/market-data.validation.js";
import type {
  AvailableQuote,
  InstrumentIdentity,
} from "../domain/market-data/market-data.types.js";
import type { ValidatedMarketOrderRequest } from "../domain/trading.types.js";
import {
  MarketDataServiceError,
  type MarketDataServiceErrorCode,
} from "./market-data.service.js";

// Provisional execution policy, independent of the quote-cache TTL and stale window.
// Five seconds limits exposure to old observations, but is not a Finnhub SLA; live use
// remains fail-closed until exchange entitlement and timestamp semantics are verified.
export const DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS = 5_000;

export interface MarketOrderQuoteSource {
  fetchQuote(instrument: InstrumentIdentity): Promise<unknown>;
}

export type MarketOrderEligibilityReason =
  | "invalid_order_request"
  | "unsupported_instrument"
  | "quote_unavailable"
  | "quote_invalid"
  | "quote_stale"
  | "quote_too_old"
  | "quote_timestamp_invalid"
  | "quote_from_future"
  | "instrument_mismatch"
  | "currency_mismatch"
  | "unsupported_data_mode"
  | "provider_entitlement_unverified"
  | "provider_error"
  | SessionEligibilityReason;

export type MarketOrderQuoteReference = Readonly<{
  exchange: AvailableQuote["exchange"];
  symbol: string;
  currency: AvailableQuote["currency"];
  lastTradedPricePaise: number;
  providerId: string;
  providerAt: Date;
  fetchedAt: Date;
  dataMode: "realtime";
  freshness: "fresh";
}>;

export type MarketOrderEligibilityResult =
  | Readonly<{
      eligible: true;
      request: ValidatedMarketOrderRequest;
      quote: MarketOrderQuoteReference;
      session: Extract<SessionEligibilityDecision, { eligible: true }>["session"];
    }>
  | Readonly<{
      eligible: false;
      reason: MarketOrderEligibilityReason;
      marketDataErrorCode?: MarketDataServiceErrorCode;
    }>;

type VerifiedEligibleResult = Extract<MarketOrderEligibilityResult, { eligible: true }>;
type VerifiedEligibilityEvidence = Readonly<{
  result: VerifiedEligibleResult;
  evaluatedAt: Date;
  maxQuoteAgeMs: number;
  sessionRevalidated: boolean;
}>;
const verifiedEligibleResults = new WeakMap<object, VerifiedEligibilityEvidence>();

/** Returns a defensive copy only for a successful result produced by this service process. */
export function getVerifiedMarketOrderEligibilityResult(
  value: unknown,
  currentInstant?: Date,
): VerifiedEligibleResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const evidence = verifiedEligibleResults.get(value);
  if (!evidence) return undefined;
  const verified = evidence.result;
  const instant = currentInstant ?? evidence.evaluatedAt;
  if (
    !isValidTimestamp(instant) ||
    instant.getTime() < verified.quote.fetchedAt.getTime() ||
    verified.quote.providerAt.getTime() > instant.getTime() ||
    instant.getTime() - verified.quote.providerAt.getTime() > evidence.maxQuoteAgeMs ||
    instant.getTime() < verified.session.opensAt.getTime() ||
    instant.getTime() >= verified.session.closesAt.getTime()
  ) return undefined;
  return Object.freeze({
    ...verified,
    quote: Object.freeze({
      ...verified.quote,
      providerAt: new Date(verified.quote.providerAt.getTime()),
      fetchedAt: new Date(verified.quote.fetchedAt.getTime()),
    }),
    session: Object.freeze({
      ...verified.session,
      opensAt: new Date(verified.session.opensAt.getTime()),
      closesAt: new Date(verified.session.closesAt.getTime()),
    }),
  });
}

/** Returns verified execution evidence only after a fresh calendar resolution. */
export function getRevalidatedMarketOrderEligibilityResult(
  value: unknown,
  currentInstant?: Date,
): VerifiedEligibleResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!verifiedEligibleResults.get(value)?.sessionRevalidated) return undefined;
  return getVerifiedMarketOrderEligibilityResult(value, currentInstant);
}

export type MarketOrderEligibilityOptions = Readonly<{
  clock?: () => Date;
  calendar?: ExchangeSessionCalendar;
  maxQuoteAgeMs?: number;
}>;

function rejection(
  reason: MarketOrderEligibilityReason,
  marketDataErrorCode?: MarketDataServiceErrorCode,
): MarketOrderEligibilityResult {
  return {
    eligible: false,
    reason,
    ...(marketDataErrorCode === undefined ? {} : { marketDataErrorCode }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTimestamp(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function quoteIdentityMismatch(
  value: unknown,
  expected: InstrumentIdentity,
): boolean {
  if (!isRecord(value)) return false;
  const identity = validateInstrumentIdentity({ exchange: value.exchange, symbol: value.symbol });
  return identity.success && (
    identity.instrument.exchange !== expected.exchange ||
    identity.instrument.symbol !== expected.symbol
  );
}

function mapMarketDataError(error: unknown): MarketOrderEligibilityResult {
  if (!(error instanceof MarketDataServiceError)) return rejection("provider_error");
  switch (error.code) {
    case "INVALID_INSTRUMENT":
    case "UNSUPPORTED_INSTRUMENT":
    case "PROVIDER_MAPPING_NOT_FOUND":
      return rejection("unsupported_instrument", error.code);
    case "QUOTE_UNAVAILABLE":
      return rejection("quote_unavailable", error.code);
    case "ENTITLEMENT_UNVERIFIED":
      return rejection("provider_entitlement_unverified", error.code);
    default:
      return rejection("provider_error", error.code);
  }
}

function copyQuoteReference(quote: Pick<
  AvailableQuote,
  "exchange" | "symbol" | "currency" | "lastTradedPricePaise" | "providerId" | "providerAt" | "fetchedAt"
>): MarketOrderQuoteReference {
  return Object.freeze({
    exchange: quote.exchange,
    symbol: quote.symbol,
    currency: quote.currency,
    lastTradedPricePaise: quote.lastTradedPricePaise,
    providerId: quote.providerId,
    providerAt: new Date(quote.providerAt.getTime()),
    fetchedAt: new Date(quote.fetchedAt.getTime()),
    dataMode: "realtime",
    freshness: "fresh",
  });
}

export class MarketOrderEligibilityService {
  private readonly clock: () => Date;
  private readonly calendar: ExchangeSessionCalendar;
  private readonly maxQuoteAgeMs: number;

  constructor(
    private readonly quoteSource: MarketOrderQuoteSource,
    options: MarketOrderEligibilityOptions = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.calendar = options.calendar ?? unavailableExchangeSessionCalendar;
    this.maxQuoteAgeMs = options.maxQuoteAgeMs ?? DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS;
    if (
      typeof this.clock !== "function" ||
      !Number.isSafeInteger(this.maxQuoteAgeMs) ||
      this.maxQuoteAgeMs < 0 ||
      !this.calendar || typeof this.calendar.resolveSession !== "function" ||
      !this.quoteSource || typeof this.quoteSource.fetchQuote !== "function"
    ) {
      throw new TypeError("Market-order eligibility configuration is invalid.");
    }
  }

  async evaluateExchangeSession(
    exchange: unknown,
    instant: Date,
  ): Promise<SessionEligibilityDecision> {
    if ((exchange !== "NSE" && exchange !== "BSE") || !isValidTimestamp(instant)) {
      return { eligible: false, reason: "session_unknown" };
    }
    return this.resolveEligibleSession(exchange, instant);
  }

  async evaluate(requestValue: ValidatedMarketOrderRequest): Promise<MarketOrderEligibilityResult> {
    const validatedRequest = validateMarketOrderRequest(requestValue);
    if (!validatedRequest.success) return rejection("invalid_order_request");
    const request = validatedRequest.request;
    const instrument: InstrumentIdentity = Object.freeze({
      exchange: request.exchange,
      symbol: request.symbol,
    });

    const beforeFetch = this.readClock();
    if (!beforeFetch) return rejection("session_unknown");
    const initialSession = await this.resolveEligibleSession(request.exchange, beforeFetch);
    if (!initialSession.eligible) return rejection(initialSession.reason);

    let quoteValue: unknown;
    try {
      quoteValue = await this.quoteSource.fetchQuote(instrument);
    } catch (error) {
      return mapMarketDataError(error);
    }

    const evaluatedAt = this.readClock();
    if (!evaluatedAt) return rejection("session_unknown");
    const currentSession = await this.resolveEligibleSession(request.exchange, evaluatedAt);
    if (!currentSession.eligible) return rejection(currentSession.reason);

    const quoteResult = this.validateEligibleQuote(quoteValue, instrument, evaluatedAt);
    if (!quoteResult.success) return quoteResult.result;

    const verifiedResult: VerifiedEligibleResult = Object.freeze({
      eligible: true,
      request,
      quote: copyQuoteReference(quoteResult.quote),
      session: Object.freeze({
        ...currentSession.session,
        opensAt: new Date(currentSession.session.opensAt.getTime()),
        closesAt: new Date(currentSession.session.closesAt.getTime()),
      }),
    });
    const exposedResult: VerifiedEligibleResult = Object.freeze({
      ...verifiedResult,
      quote: copyQuoteReference(quoteResult.quote),
      session: Object.freeze({
        ...verifiedResult.session,
        opensAt: new Date(verifiedResult.session.opensAt.getTime()),
        closesAt: new Date(verifiedResult.session.closesAt.getTime()),
      }),
    });
    verifiedEligibleResults.set(exposedResult, Object.freeze({
      result: verifiedResult,
      evaluatedAt: new Date(evaluatedAt.getTime()),
      maxQuoteAgeMs: this.maxQuoteAgeMs,
      sessionRevalidated: false,
    }));
    return exposedResult;
  }

  /**
   * Resolve the exchange calendar again for a previously verified quote. This does not
   * fetch or replace market data; it refreshes only the session evidence immediately
   * before the caller starts its transaction.
   */
  async revalidateSession(value: unknown): Promise<MarketOrderEligibilityResult> {
    if (typeof value !== "object" || value === null) return rejection("session_unknown");
    const evidence = verifiedEligibleResults.get(value);
    if (!evidence) return rejection("session_unknown");

    const instant = this.readClock();
    if (!instant) return rejection("session_unknown");
    const { result } = evidence;
    const quote = result.quote;
    if (!isValidTimestamp(quote.providerAt) || !isValidTimestamp(quote.fetchedAt)) {
      return rejection("quote_timestamp_invalid");
    }
    if (instant.getTime() < quote.fetchedAt.getTime()) {
      return rejection("quote_timestamp_invalid");
    }
    if (quote.providerAt.getTime() > instant.getTime()) {
      return rejection("quote_from_future");
    }
    if (instant.getTime() - quote.providerAt.getTime() > evidence.maxQuoteAgeMs) {
      return rejection("quote_too_old");
    }

    const currentSession = await this.resolveEligibleSession(result.request.exchange, instant);
    if (!currentSession.eligible) return rejection(currentSession.reason);

    const refreshed: VerifiedEligibleResult = Object.freeze({
      ...result,
      quote: copyQuoteReference(quote),
      session: Object.freeze({
        ...currentSession.session,
        opensAt: new Date(currentSession.session.opensAt.getTime()),
        closesAt: new Date(currentSession.session.closesAt.getTime()),
      }),
    });
    const exposed: VerifiedEligibleResult = Object.freeze({
      ...refreshed,
      quote: copyQuoteReference(quote),
      session: Object.freeze({
        ...refreshed.session,
        opensAt: new Date(refreshed.session.opensAt.getTime()),
        closesAt: new Date(refreshed.session.closesAt.getTime()),
      }),
    });
    verifiedEligibleResults.set(exposed, Object.freeze({
      result: refreshed,
      evaluatedAt: new Date(instant.getTime()),
      maxQuoteAgeMs: evidence.maxQuoteAgeMs,
      sessionRevalidated: true,
    }));
    return exposed;
  }

  private readClock(): Date | undefined {
    try {
      const value = this.clock();
      return isValidTimestamp(value) ? new Date(value.getTime()) : undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveEligibleSession(
    exchange: ValidatedMarketOrderRequest["exchange"],
    instant: Date,
  ): Promise<SessionEligibilityDecision> {
    try {
      const resolution = await this.calendar.resolveSession(exchange, new Date(instant.getTime()));
      return evaluateExchangeSessionState(exchange, instant, resolution);
    } catch {
      return { eligible: false, reason: "session_unknown" };
    }
  }

  private validateEligibleQuote(
    value: unknown,
    instrument: InstrumentIdentity,
    now: Date,
  ):
    | { success: true; quote: AvailableQuote }
    | { success: false; result: MarketOrderEligibilityResult } {
    if (!isRecord(value)) {
      return { success: false, result: rejection("quote_invalid") };
    }
    if (quoteIdentityMismatch(value, instrument)) {
      return { success: false, result: rejection("instrument_mismatch") };
    }
    if (value.currency !== "INR") {
      return { success: false, result: rejection("currency_mismatch") };
    }
    if (value.dataMode !== "realtime" && value.dataMode !== "delayed") {
      return { success: false, result: rejection("unsupported_data_mode") };
    }
    if (!isValidTimestamp(value.fetchedAt)) {
      return { success: false, result: rejection("quote_timestamp_invalid") };
    }
    if (value.freshness !== "unavailable" && !isValidTimestamp(value.providerAt)) {
      return { success: false, result: rejection("quote_timestamp_invalid") };
    }

    const validated = validateQuote(value);
    if (!validated.success) {
      if (validated.error === "provider_timestamp_after_fetched_at") {
        return { success: false, result: rejection("quote_timestamp_invalid") };
      }
      return { success: false, result: rejection("quote_invalid") };
    }
    const quote = validated.quote;
    if (quote.exchange !== instrument.exchange || quote.symbol !== instrument.symbol) {
      return { success: false, result: rejection("instrument_mismatch") };
    }
    if (quote.freshness === "unavailable") {
      return { success: false, result: rejection("quote_unavailable") };
    }
    if (quote.dataMode !== "realtime") {
      return { success: false, result: rejection("unsupported_data_mode") };
    }
    if (quote.freshness !== "fresh") {
      return { success: false, result: rejection("quote_stale") };
    }
    if (quote.providerAt.getTime() > now.getTime()) {
      return { success: false, result: rejection("quote_from_future") };
    }
    if (quote.fetchedAt.getTime() > now.getTime()) {
      return { success: false, result: rejection("quote_timestamp_invalid") };
    }
    if (now.getTime() - quote.providerAt.getTime() > this.maxQuoteAgeMs) {
      return { success: false, result: rejection("quote_too_old") };
    }
    return { success: true, quote };
  }
}

export function createMarketOrderEligibilityService(
  quoteSource: MarketOrderQuoteSource,
  options?: MarketOrderEligibilityOptions,
): MarketOrderEligibilityService {
  return new MarketOrderEligibilityService(quoteSource, options);
}
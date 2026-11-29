import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAuth } from "../auth/session-context";
import {
  fetchMarketDataQuote,
  formatMarketTimestamp,
  normalizeInstrumentIdentity,
  MARKET_DATA_EXCHANGES,
  type MarketDataQuote,
} from "../market-data/market-data-api";
import {
  fetchPortfolio,
  fetchPortfolioPositions,
  formatInrFromPaise,
  type Portfolio,
  type PortfolioPosition,
} from "../portfolio/portfolio-api";
import {
  createMarketOrderIdempotencyKey,
  MarketOrderApiError,
  submitMarketOrder,
  type MarketOrderReceipt,
} from "./market-order-api";
import {
  clearOrderRetryKey,
  getOrCreateOrderRetryKey,
  isDefinitiveOrderRejection,
} from "./order-retry-storage";

type PositionsState =
  | { status: "loading" }
  | { status: "loaded"; positions: readonly PortfolioPosition[] }
  | { status: "unavailable" };

function apiMessage(error: unknown): string {
  if (!(error instanceof MarketOrderApiError)) return "We couldn't complete the paper order. Please try again.";
  switch (error.code) {
    case "execution_outcome_unknown":
      return "The execution outcome is uncertain. Keep this order unchanged and retry to check the original request safely.";
    case "request_in_progress":
      return "This order request is still processing. Wait, then retry the same details.";
    case "network_error":
      return "The connection was interrupted. Retry the same details to check the original request safely.";
    case "market_data_entitlement_unverified":
    case "market_data_unavailable":
    case "market_data_provider_configuration_invalid":
    case "session_unknown":
      return "The server cannot verify market-data access or the NSE/BSE trading session, so this order was not made.";
    case "market_closed":
    case "non_trading_day":
    case "session_not_eligible":
      return "Market orders are unavailable outside an eligible NSE/BSE trading session.";
    case "quote_not_eligible":
    case "quote_unavailable":
      return "The server could not verify a fresh eligible quote. No order was executed.";
    case "unsupported_instrument":
      return "This exchange and symbol combination is not mapped for automatic trading.";
    case "insufficient_buying_power":
      return "There isn't enough available virtual cash for this BUY order.";
    case "insufficient_available_shares":
      return "There aren't enough unreserved shares for this SELL order.";
    case "invalid_order_request":
      return "The order details were rejected. Check the exchange, symbol, side, and whole-share quantity.";
    default:
      return error.status >= 500
        ? "The order service is unavailable. The same request key will be retained for a safe retry."
        : "The order was rejected. Review the details and try again.";
  }
}

function estimatedNotionalPaise(pricePaise: number, quantity: number): number | null {
  const total = BigInt(pricePaise) * BigInt(quantity);
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null;
}

function positionForInstrument(
  positions: PositionsState,
  exchange: string,
  symbol: string,
): PortfolioPosition | undefined {
  if (positions.status !== "loaded") return undefined;
  return positions.positions.find((position) =>
    position.exchange === exchange && position.symbol === symbol);
}

export function MarketOrderPanel() {
  const { state: authState } = useAuth();
  const [exchange, setExchange] = useState<(typeof MARKET_DATA_EXCHANGES)[number]>("NSE");
  const [symbol, setSymbol] = useState("");
  const [side, setSide] = useState<"BUY" | "SELL">("BUY");
  const [quantity, setQuantity] = useState("");
  const [quote, setQuote] = useState<MarketDataQuote | null>(null);
  const [quoteError, setQuoteError] = useState("");
  const [isLoadingQuote, setIsLoadingQuote] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [receipt, setReceipt] = useState<MarketOrderReceipt | null>(null);
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null);
  const [positions, setPositions] = useState<PositionsState>({ status: "loading" });
  const submitting = useRef(false);

  const refreshBalances = useCallback(async (): Promise<void> => {
    const [portfolioResult, positionsResult] = await Promise.all([
      fetchPortfolio(),
      fetchPortfolioPositions(),
    ]);
    setPortfolio(portfolioResult.status === "loaded" ? portfolioResult.portfolio : null);
    setPositions(positionsResult.status === "loaded"
      ? { status: "loaded", positions: positionsResult.positions }
      : { status: "unavailable" });
  }, []);

  useEffect(() => {
    void refreshBalances();
  }, [refreshBalances]);

  function resetQuote(): void {
    setQuote(null);
    setQuoteError("");
    setReceipt(null);
    setFormError("");
  }

  async function loadQuote(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    const instrument = normalizeInstrumentIdentity({ exchange, symbol });
    if (!instrument) {
      setQuoteError("Enter a valid NSE or BSE stock symbol.");
      return;
    }
    setIsLoadingQuote(true);
    setQuoteError("");
    setFormError("");
    try {
      setQuote(await fetchMarketDataQuote(instrument));
    } catch {
      setQuote(null);
      setQuoteError("A quote could not be verified for this exchange and symbol.");
    } finally {
      setIsLoadingQuote(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting.current) return;
    setFormError("");
    setReceipt(null);
    const instrument = normalizeInstrumentIdentity({ exchange, symbol });
    const parsedQuantity = /^\d+$/.test(quantity) ? Number(quantity) : Number.NaN;
    if (!instrument) {
      setFormError("Enter a valid NSE or BSE stock symbol.");
      return;
    }
    if (!Number.isSafeInteger(parsedQuantity) || parsedQuantity <= 0) {
      setFormError("Quantity must be a positive whole number of shares.");
      return;
    }
    if (side === "SELL" && positions.status === "loaded" && parsedQuantity > availableShares) {
      setFormError(`Only ${availableShares} unreserved shares are currently available for this instrument.`);
      return;
    }
    if (
      !quote || quote.exchange !== instrument.exchange || quote.symbol !== instrument.symbol ||
      quote.freshness !== "fresh" || quote.dataMode !== "realtime" ||
      quote.lastTradedPricePaise === null
    ) {
      setFormError("Load a fresh real-time quote for this exact exchange and symbol before submitting.");
      return;
    }
    const input = {
      exchange: instrument.exchange,
      symbol: instrument.symbol,
      side,
      orderType: "MARKET" as const,
      quantity: parsedQuantity,
    };
    const fingerprint = JSON.stringify(input);
    if (authState.status !== "authenticated") {
      setFormError("Your session could not be verified. Sign in again before submitting an order.");
      return;
    }
    const retryKey = await getOrCreateOrderRetryKey(
      authState.user.id,
      fingerprint,
      createMarketOrderIdempotencyKey,
    );
    if (retryKey.kind !== "ready") {
      setFormError("The browser couldn't safely preserve and coordinate this order's retry key. No order was submitted; enable browser storage and cross-tab locking, then try again.");
      return;
    }
    submitting.current = true;
    setIsSubmitting(true);
    try {
      const result = await submitMarketOrder(input, retryKey.key);
      if (!clearOrderRetryKey(authState.user.id, fingerprint, retryKey.key)) {
        setFormError("The order completed, but its saved retry key could not be cleared. Retrying the same details will only retrieve the original result.");
      }
      setReceipt(result);
      await refreshBalances();
    } catch (error) {
      if (error instanceof MarketOrderApiError && [
        "market_data_entitlement_unverified",
        "market_data_unavailable",
        "market_closed",
        "non_trading_day",
        "session_not_eligible",
        "session_unknown",
        "quote_not_eligible",
        "quote_unavailable",
        "unsupported_instrument",
      ].includes(error.code)) setQuote(null);
      const retryKeyCleared = !(
        error instanceof MarketOrderApiError &&
        isDefinitiveOrderRejection(error.status, error.code)
      ) || clearOrderRetryKey(authState.user.id, fingerprint, retryKey.key);
      setFormError(retryKeyCleared
        ? apiMessage(error)
        : `${apiMessage(error)} The order was rejected, but its saved retry key could not be cleared.`);
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  }

  const instrument = normalizeInstrumentIdentity({ exchange, symbol });
  const parsedQuantity = /^\d+$/.test(quantity) ? Number(quantity) : Number.NaN;
  const estimatedPaise = quote?.freshness === "fresh" && quote.dataMode === "realtime" &&
    Number.isSafeInteger(parsedQuantity) && parsedQuantity > 0
    ? estimatedNotionalPaise(quote.lastTradedPricePaise, parsedQuantity)
    : null;
  const heldPosition = instrument
    ? positionForInstrument(positions, instrument.exchange, instrument.symbol)
    : undefined;
  const availableShares = heldPosition
    ? heldPosition.quantity - heldPosition.reservedQuantity
    : 0;
  const canSubmit = !isSubmitting && !isLoadingQuote && quote?.freshness === "fresh" &&
    quote.dataMode === "realtime" && quote.exchange === instrument?.exchange &&
    quote.symbol === instrument?.symbol && estimatedPaise !== null;

  return <section className="market-order-panel" aria-labelledby="market-order-title">
    <header className="market-order-heading">
      <div><p className="eyebrow">Paper trading · NSE &amp; BSE</p><h2 id="market-order-title">Market order</h2></div>
      <p>Server checks the quote and trading session again. Orders are simulated and never routed to a broker.</p>
    </header>

    {formError && <p className="market-order-message market-order-error" role="alert">{formError}</p>}
    {receipt && <p className="market-order-message market-order-success" role="status">
      {receipt.replayed
        ? `Original request confirmed: ${receipt.orderStatus}. No new execution was created.`
        : `${receipt.side} ${receipt.quantity} ${receipt.exchange} · ${receipt.symbol} completed at ${formatInrFromPaise(receipt.executionPricePaise)} per share; gross value ${formatInrFromPaise(receipt.grossValuePaise)}.`}
    </p>}

    <form className="market-order-form" onSubmit={(event) => void loadQuote(event)}>
      <div className="market-order-field">
        <label htmlFor="market-order-exchange">Exchange</label>
        <select id="market-order-exchange" value={exchange} onChange={(event) => {
          setExchange(event.target.value as typeof exchange);
          resetQuote();
        }} disabled={isSubmitting}>
          {MARKET_DATA_EXCHANGES.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </div>
      <div className="market-order-field">
        <label htmlFor="market-order-symbol">Stock symbol</label>
        <input id="market-order-symbol" value={symbol} maxLength={30} autoComplete="off" placeholder="e.g. RELIANCE" onChange={(event) => {
          setSymbol(event.target.value.toUpperCase());
          resetQuote();
        }} disabled={isSubmitting} required />
      </div>
      <button className="button button-secondary" type="submit" disabled={isLoadingQuote || isSubmitting}>
        {isLoadingQuote ? "Checking quote…" : "Check quote"}
      </button>
    </form>

    {quoteError && <p className="market-order-message market-order-error" role="alert">{quoteError}</p>}
    {quote && <div className="market-order-quote" role="status">
      <strong>{quote.exchange} · {quote.symbol}</strong>
      {quote.freshness === "unavailable"
        ? <p>Quote unavailable. Automatic execution remains blocked; no price is estimated.</p>
        : <>
          <p>{quote.freshness === "fresh" ? "Fresh when checked" : "Stale quote"} · {quote.dataMode === "realtime" ? "Real-time mode" : "Delayed mode"} · {quote.providerId}</p>
          <p>Observed {formatMarketTimestamp(quote.providerAt)} · Retrieved {formatMarketTimestamp(quote.fetchedAt)}</p>
          <p>Last traded price: {formatInrFromPaise(quote.lastTradedPricePaise)}</p>
        </>}
    </div>}

    <form className="market-order-submit-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <div className="market-order-field">
        <label htmlFor="market-order-side">Side</label>
        <select id="market-order-side" value={side} onChange={(event) => {
          setSide(event.target.value as typeof side);
          setReceipt(null);
        }} disabled={isSubmitting}>
          <option value="BUY">BUY</option><option value="SELL">SELL</option>
        </select>
      </div>
      <div className="market-order-field">
        <label htmlFor="market-order-quantity">Quantity (whole shares)</label>
        <input id="market-order-quantity" inputMode="numeric" value={quantity} onChange={(event) => {
          setQuantity(event.target.value);
          setReceipt(null);
        }} placeholder="1" disabled={isSubmitting} required />
      </div>
      <div className="market-order-balance" role="status">
        {side === "BUY"
          ? <span>Available virtual cash: {portfolio ? formatInrFromPaise(portfolio.availableCashPaise) : "Unavailable"}</span>
          : <span>Available shares: {positions.status === "loading" ? "Loading" : positions.status === "loaded" ? availableShares : "Unavailable"}</span>}
        <span>Estimated notional: {estimatedPaise === null ? "Unavailable" : formatInrFromPaise(estimatedPaise)}</span>
      </div>
      <button className="button button-primary" type="submit" disabled={!canSubmit}>
        {isSubmitting ? "Submitting…" : `Submit ${side} paper order`}
      </button>
    </form>
    <p className="market-order-disclaimer">
      Estimated notional uses the displayed quote; it is not a guaranteed execution price. Fees, taxes, and profit/loss are not estimated. A quote is not execution approval: the server enforces current provider, freshness, exchange-session, portfolio, and reservation checks.
    </p>
  </section>;
}

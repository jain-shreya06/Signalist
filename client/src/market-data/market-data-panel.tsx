import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/session-context";
import {
  inclusiveUtcDateRange,
  MARKET_DATA_EXCHANGES,
  MARKET_DATA_INTERVALS,
  MarketDataApiError,
  normalizeInstrumentIdentity,
  type HistoricalInterval,
  type InstrumentIdentity,
} from "./market-data-api";
import { MarketDataRequestController } from "./market-data-controller";
import { HistoricalView, QuoteView } from "./market-data-views";

export function MarketDataPanel() {
  const [controller] = useState(() => new MarketDataRequestController());
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [exchange, setExchange] = useState<(typeof MARKET_DATA_EXCHANGES)[number]>("NSE");
  const [symbol, setSymbol] = useState("");
  const [interval, setInterval] = useState<HistoricalInterval>("1d");
  const [fromDate, setFromDate] = useState(() => dateDaysAgo(7));
  const [toDate, setToDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [instrumentError, setInstrumentError] = useState("");
  const { refreshSession } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const sessionRefreshStarted = useRef(false);

  useEffect(() => () => controller.cancelAll(), [controller]);

  const sessionExpired = [snapshot.quote, snapshot.candles].some((state) =>
    state.status === "error" && state.error instanceof MarketDataApiError && state.error.code === "unauthorized");

  useEffect(() => {
    if (!sessionExpired || sessionRefreshStarted.current) return;
    sessionRefreshStarted.current = true;
    let active = true;
    void refreshSession().then((session) => {
      if (active && session.status === "unauthenticated") {
        navigate("/sign-in", { replace: true, state: { from: location } });
      }
    });
    return () => { active = false; };
  }, [location, navigate, refreshSession, sessionExpired]);

  function resetMarketData(): void {
    controller.cancelAll();
    setInstrumentError("");
  }

  function updateExchange(value: string): void {
    if (value !== exchange) resetMarketData();
    if (MARKET_DATA_EXCHANGES.includes(value as (typeof MARKET_DATA_EXCHANGES)[number])) {
      setExchange(value as (typeof MARKET_DATA_EXCHANGES)[number]);
    }
  }

  function updateSymbol(value: string): void {
    if (value !== symbol) resetMarketData();
    setSymbol(value.toUpperCase());
  }

  function currentInstrument(): InstrumentIdentity | null {
    return normalizeInstrumentIdentity({ exchange, symbol });
  }

  function handleQuoteSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const instrument = currentInstrument();
    if (!instrument) {
      setInstrumentError("Enter a valid NSE or BSE stock symbol.");
      return;
    }
    setInstrumentError("");
    void controller.loadQuote(instrument);
  }

  function handleCandlesSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const instrument = currentInstrument();
    const range = inclusiveUtcDateRange(fromDate, toDate);
    if (!instrument) {
      setInstrumentError("Enter a valid NSE or BSE stock symbol.");
      return;
    }
    if (!range) {
      controller.cancelCandles();
      setInstrumentError("Choose a valid date range with the start date before the end date.");
      return;
    }
    setInstrumentError("");
    void controller.loadCandles({ ...instrument, interval, ...range });
  }

  return <section className="market-data-panel" aria-labelledby="market-data-title">
    <div className="market-data-heading">
      <div><p className="eyebrow">NSE &amp; BSE equities</p><h2 id="market-data-title">Market data</h2></div>
      <p>Data is provided only when exchange access is verified.</p>
    </div>

    <form className="market-data-instrument-form" onSubmit={handleQuoteSubmit}>
      <div className="market-data-field">
        <label htmlFor="market-data-exchange">Exchange</label>
        <select id="market-data-exchange" value={exchange} onChange={(event) => updateExchange(event.target.value)}>
          {MARKET_DATA_EXCHANGES.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </div>
      <div className="market-data-field market-data-symbol-field">
        <label htmlFor="market-data-symbol">Stock symbol</label>
        <input
          id="market-data-symbol"
          autoComplete="off"
          maxLength={30}
          placeholder="e.g. RELIANCE"
          value={symbol}
          onChange={(event) => updateSymbol(event.target.value)}
          required
        />
      </div>
      <button className="button button-primary" type="submit" disabled={snapshot.quote.status === "loading"}>
        {snapshot.quote.status === "loading" ? "Loading quote…" : snapshot.quote.data ? "Refresh quote" : "Load quote"}
      </button>
    </form>

    {instrumentError && <p className="market-data-validation" role="alert">{instrumentError}</p>}
    <QuoteView state={snapshot.quote} />

    <form className="market-data-history-form" onSubmit={handleCandlesSubmit}>
      <div className="market-data-section-heading">
        <div><p className="eyebrow">Historical data</p><h3>Price history</h3></div>
        <button className="button button-secondary" type="submit" disabled={snapshot.candles.status === "loading"}>
          {snapshot.candles.status === "loading" ? "Loading candles…" : "Load history"}
        </button>
      </div>
      <div className="market-data-history-fields">
        <div className="market-data-field">
          <label htmlFor="market-data-interval">Interval</label>
          <select id="market-data-interval" value={interval} onChange={(event) => {
            setInterval(event.target.value as HistoricalInterval);
            controller.cancelCandles();
          }}>
            {MARKET_DATA_INTERVALS.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </div>
        <div className="market-data-field">
          <label htmlFor="market-data-from">From (UTC)</label>
          <input id="market-data-from" type="date" value={fromDate} onChange={(event) => {
            setFromDate(event.target.value);
            controller.cancelCandles();
          }} required />
        </div>
        <div className="market-data-field">
          <label htmlFor="market-data-to">Through (UTC)</label>
          <input id="market-data-to" type="date" value={toDate} onChange={(event) => {
            setToDate(event.target.value);
            controller.cancelCandles();
          }} required />
        </div>
      </div>
    </form>
    <HistoricalView state={snapshot.candles} />
    <p className="market-data-disclaimer">Market data may be unavailable until provider entitlement is verified. This view does not place or execute orders.</p>
  </section>;
}

function dateDaysAgo(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}
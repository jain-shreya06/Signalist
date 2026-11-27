import * as React from "react";
import { formatInrFromPaise } from "../portfolio/portfolio-api";
import {
  formatMarketTimestamp,
  formatMarketVolume,
  marketDataErrorMessage,
  type AvailableMarketDataQuote,
  type HistoricalCandle,
  type HistoricalCandleRequest,
  type InstrumentIdentity,
  type MarketDataQuote,
} from "./market-data-api";
import type { MarketDataLoadState } from "./market-data-controller";

type QuoteState = MarketDataLoadState<MarketDataQuote, InstrumentIdentity>;
type CandlesState = MarketDataLoadState<readonly HistoricalCandle[], HistoricalCandleRequest>;

export function QuoteView({ state }: { state: QuoteState }) {
  if (state.status === "idle") {
    return <p className="market-data-message" role="status">Choose an exchange and stock symbol, then load a quote.</p>;
  }
  if (state.status === "loading" && !state.data) {
    return <p className="market-data-message" role="status">Loading quote for {state.request?.symbol}…</p>;
  }
  if (state.status === "error") {
    return <MarketDataError message={marketDataErrorMessage(state.error)} />;
  }
  if (!state.data) return <p className="market-data-message" role="status">Quote unavailable.</p>;
  if (state.data.freshness === "unavailable") {
    return <div className="market-data-unavailable" role="status">
      <h3>{state.data.symbol} · {state.data.exchange}</h3>
      <p>Quote data is currently unavailable. No price is being displayed.</p>
      <p>Last checked {formatMarketTimestamp(state.data.fetchedAt)}</p>
    </div>;
  }

  const quote = state.data;
  const staleMessage = quote.freshness === "stale" ? staleReasonMessage(quote.staleReason) : "";
  return <React.Fragment><section className={`market-data-quote ${quote.freshness === "stale" ? "market-data-stale" : ""}`} aria-labelledby="market-quote-title" aria-live="polite">
    <div className="market-data-quote-heading">
      <div>
        <p className="eyebrow">{quote.exchange} · {quote.symbol}</p>
        <h3 id="market-quote-title">{quote.currency} quote</h3>
      </div>
      <span className={`market-data-status ${quote.freshness === "stale" ? "market-data-status-stale" : ""}`}>
        {quote.freshness === "stale" ? "Stale quote" : "Fresh quote"}
      </span>
    </div>
    {state.status === "loading" && <p className="market-data-refreshing" role="status">Refreshing; shown values retain their original timestamps.</p>}
    {staleMessage && <p className="market-data-stale-reason">{staleMessage}</p>}
    <p className="market-data-last-price"><span>Last traded price</span><strong>{formatInrFromPaise(quote.lastTradedPricePaise)}</strong></p>
    <dl className="market-data-quote-grid">
      <MarketValue label="Open" value={formatInrFromPaise(quote.openPaise)} />
      <MarketValue label="High" value={formatInrFromPaise(quote.highPaise)} />
      <MarketValue label="Low" value={formatInrFromPaise(quote.lowPaise)} />
      <MarketValue label="Previous close" value={formatInrFromPaise(quote.previousClosePaise)} />
      <MarketValue label="Volume" value={formatMarketVolume(quote.volume.value, quote.volume.unit)} />
      <MarketValue label="Data mode" value={quote.dataMode === "realtime" ? "Real-time" : "Delayed"} />
    </dl>
    <dl className="market-data-timestamps">
      <MarketValue label="Provider timestamp" value={formatMarketTimestamp(quote.providerAt)} />
      <MarketValue label="Signalist fetched" value={formatMarketTimestamp(quote.fetchedAt)} />
    </dl>
  </section></React.Fragment>;
}

export function HistoricalView({ state }: { state: CandlesState }) {
  if (state.status === "idle") {
    return <p className="market-data-message" role="status">Choose an interval and date range to request historical candles.</p>;
  }
  if (state.status === "loading" && !state.data) {
    return <p className="market-data-message" role="status">Loading {state.request?.symbol} historical candles…</p>;
  }
  if (state.status === "error") return <MarketDataError message={marketDataErrorMessage(state.error)} />;
  if (!state.data) return <p className="market-data-message" role="status">Historical data unavailable.</p>;
  if (state.data.length === 0) {
    return <div className="market-data-unavailable" role="status"><p>No historical candles were returned for this instrument, interval, and date range.</p></div>;
  }

  const candles = state.data;
  const first = candles[0]!;
  const last = candles[candles.length - 1]!;
  return <React.Fragment><section className="market-data-history" aria-labelledby="market-history-title" aria-live="polite">
    <div className="market-data-history-summary">
      <div><p className="eyebrow">{first.exchange} · {first.symbol} · {first.interval}</p><h3 id="market-history-title">{candles.length} historical {candles.length === 1 ? "candle" : "candles"}</h3></div>
      <p>{formatMarketTimestamp(first.timestamp)} — {formatMarketTimestamp(last.timestamp)}</p>
    </div>
    {state.status === "loading" && <p className="market-data-refreshing" role="status">Refreshing this range; existing candles are unchanged.</p>}
    <CandleChart candles={candles} />
    <div className="market-data-table-scroll" role="region" aria-label="Historical candle details" tabIndex={0}>
      <table className="market-data-table">
        <thead><tr><th scope="col">Time (UTC)</th><th scope="col">Open (INR)</th><th scope="col">High (INR)</th><th scope="col">Low (INR)</th><th scope="col">Close (INR)</th><th scope="col">Volume</th><th scope="col">Data mode</th><th scope="col">Provider</th></tr></thead>
        <tbody>{candles.map((candle) => <tr key={candle.timestamp}>
          <th scope="row">{formatMarketTimestamp(candle.timestamp)}</th>
          <td>{formatInrFromPaise(candle.openPaise)}</td>
          <td>{formatInrFromPaise(candle.highPaise)}</td>
          <td>{formatInrFromPaise(candle.lowPaise)}</td>
          <td>{formatInrFromPaise(candle.closePaise)}</td>
          <td>{formatMarketVolume(candle.volume.value, candle.volume.unit)}</td>
          <td>{formatDataMode(candle.dataMode)}</td>
          <td>{candle.providerId}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section></React.Fragment>;
}

function MarketValue({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function MarketDataError({ message }: { message: string }) {
  return <p className="market-data-error" role="alert">{message}</p>;
}

function CandleChart({ candles }: { candles: readonly HistoricalCandle[] }) {
  const width = 720;
  const height = 250;
  const padding = { top: 22, right: 12, bottom: 20, left: 12 };
  let minimum = Number.MAX_SAFE_INTEGER;
  let maximum = 0;
  for (const candle of candles) {
    minimum = Math.min(minimum, candle.lowPaise);
    maximum = Math.max(maximum, candle.highPaise);
  }
  const range = Math.max(1, maximum - minimum);
  const plotHeight = height - padding.top - padding.bottom;
  const plotWidth = width - padding.left - padding.right;
  const slot = plotWidth / candles.length;
  const y = (price: number) => padding.top + ((maximum - price) / range) * plotHeight;
  const candleLabel = `${candles[0]?.symbol ?? "Stock"} historical ${candles[0]?.interval ?? ""} candlesticks`;

  return <div className="market-data-chart-wrap">
    <svg className="market-data-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={candleLabel}>
      <line x1={padding.left} x2={width - padding.right} y1={height - padding.bottom} y2={height - padding.bottom} className="market-chart-axis" />
      {candles.map((candle, index) => {
        const center = padding.left + slot * (index + 0.5);
        const bodyWidth = Math.max(2, Math.min(12, slot * 0.58));
        const openY = y(candle.openPaise);
        const closeY = y(candle.closePaise);
        const bodyTop = Math.min(openY, closeY);
        const bodyHeight = Math.max(1, Math.abs(closeY - openY));
        const rising = candle.closePaise >= candle.openPaise;
        return <g key={candle.timestamp} className={rising ? "market-chart-up" : "market-chart-down"}>
          <title>{`${formatMarketTimestamp(candle.timestamp)} · O ${formatInrFromPaise(candle.openPaise)} · H ${formatInrFromPaise(candle.highPaise)} · L ${formatInrFromPaise(candle.lowPaise)} · C ${formatInrFromPaise(candle.closePaise)}`}</title>
          <line x1={center} x2={center} y1={y(candle.highPaise)} y2={y(candle.lowPaise)} className="market-chart-wick" />
          <rect x={center - bodyWidth / 2} y={bodyTop} width={bodyWidth} height={bodyHeight} rx="1" className="market-chart-body" />
        </g>;
      })}
    </svg>
    <div className="market-data-chart-legend"><span><i className="market-chart-up-key" /> Close ≥ open</span><span><i className="market-chart-down-key" /> Close &lt; open</span><span>Prices in INR</span></div>
  </div>;
}

function formatDataMode(mode: HistoricalCandle["dataMode"]): string {
  if (mode === "realtime") return "Real-time";
  if (mode === "delayed") return "Delayed";
  return "End-of-day";
}

function staleReasonMessage(reason: AvailableMarketDataQuote["staleReason"]): string {
  if (reason === "provider_timeout") return "The latest provider refresh timed out; this quote is stale.";
  if (reason === "provider_rate_limited") return "The latest provider refresh was rate limited; this quote is stale.";
  if (reason === "provider_unavailable") return "The provider could not refresh this quote; the displayed quote is stale.";
  if (reason === "quote_unavailable") return "A fresh quote was unavailable; the displayed quote is stale.";
  return "A fresh provider quote could not be confirmed; the displayed quote is stale.";
}
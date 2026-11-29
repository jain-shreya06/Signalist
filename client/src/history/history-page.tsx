import React, { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { formatInrFromPaise } from "../portfolio/portfolio-api";
import {
  fetchOrderHistory,
  fetchTradeHistory,
  HistoryApiError,
  type HistoryFilters,
  type HistoryPage as HistoryPageResult,
  type OrderHistoryItem,
  type TradeHistoryItem,
} from "./history-api";

type HistoryTab = "orders" | "trades";
type LoadState<T> =
  | { status: "loading" }
  | { status: "loaded"; result: HistoryPageResult<T> }
  | { status: "error"; message: string };

type DraftFilters = {
  exchange: string;
  symbol: string;
  side: string;
  orderType: string;
  status: string;
  from: string;
  to: string;
};

const EMPTY_FILTERS: DraftFilters = {
  exchange: "ALL",
  symbol: "",
  side: "ALL",
  orderType: "ALL",
  status: "ALL",
  from: "",
  to: "",
};

function apiMessage(error: unknown): string {
  if (!(error instanceof HistoryApiError)) return "We couldn't load history. Try again.";
  switch (error.code) {
    case "unauthorized": return "Your session has expired. Sign in again to view your history.";
    case "unavailable": return "History is temporarily unavailable. Try again shortly.";
    case "network_error": return "Couldn't connect to history. Check your connection and try again.";
    case "invalid_query":
    case "invalid_date_range": return "Check the selected filters and date range, then try again.";
    default: return "We couldn't load your history. Refresh or try again.";
  }
}

function displayTimestamp(value: string | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unavailable";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZoneName: "short",
  }).format(date);
}

function selectedFilters(draft: DraftFilters, tab: HistoryTab): HistoryFilters {
  return {
    ...(draft.exchange === "ALL" ? {} : { exchange: draft.exchange as "NSE" | "BSE" }),
    ...(draft.symbol.trim() === "" ? {} : { symbol: draft.symbol.trim() }),
    ...(draft.side === "ALL" ? {} : { side: draft.side as "BUY" | "SELL" }),
    ...(tab === "orders" && draft.orderType !== "ALL"
      ? { orderType: draft.orderType as "MARKET" | "LIMIT" | "STOP_LOSS" }
      : {}),
    ...(tab === "orders" && draft.status !== "ALL"
      ? { status: draft.status as OrderHistoryItem["status"] }
      : {}),
    ...(draft.from === "" ? {} : { from: draft.from }),
    ...(draft.to === "" ? {} : { to: draft.to }),
  };
}

function OrderHistoryTable({ orders }: Readonly<{ orders: readonly OrderHistoryItem[] }>) {
  return <div className="history-table-scroll">
    <table className="history-table" aria-label="Order history">
      <thead><tr><th>Order</th><th>Instrument</th><th>Side</th><th>Type and relationship</th><th>Quantity</th><th>Order price</th><th>Status</th><th>Created / updated</th><th>Terminal time</th></tr></thead>
      <tbody>{orders.map((order) => {
        const price = order.orderType === "LIMIT"
          ? `${formatInrFromPaise(order.limitPricePaise!)} limit`
          : order.orderType === "STOP_LOSS"
            ? `${formatInrFromPaise(order.stopPricePaise!)} trigger`
            : "Not applicable";
        const relationship = order.bracketRole === "ENTRY"
          ? `Entry · take-profit ${order.bracketTakeProfitOrderId?.slice(-6) ?? "unavailable"} · stop-loss ${order.bracketStopLossOrderId?.slice(-6) ?? "unavailable"}`
          : order.bracketParentOrderId
            ? `${order.bracketRole === "TAKE_PROFIT" ? "Take-profit" : "Stop-loss"} child · parent ${order.bracketParentOrderId.slice(-6)} · inactive`
            : order.bracketId
              ? `Bracket ${order.bracketId.slice(-6)}`
              : "—";
        const terminal = [
          order.cancelledAt ? `Cancelled ${displayTimestamp(order.cancelledAt)}` : null,
          order.expiredAt ? `Expired ${displayTimestamp(order.expiredAt)}` : null,
          order.reconciliationRequiredAt ? `Held for reconciliation ${displayTimestamp(order.reconciliationRequiredAt)}` : null,
          order.completedAt ? `Completed ${displayTimestamp(order.completedAt)}` : null,
          order.rejectedAt ? `Rejected ${displayTimestamp(order.rejectedAt)}` : null,
        ].filter((entry): entry is string => entry !== null);
        return <tr key={order.id}>
          <th scope="row"><code>{order.id}</code></th>
          <td>{order.exchange} · {order.symbol}</td>
          <td><span className={`history-side history-side-${order.side.toLowerCase()}`}>{order.side}</span></td>
          <td>{order.orderType}<small>{relationship}</small></td>
          <td>{order.quantity} requested<small>{order.filledQuantity} filled · {order.remainingQuantity} remaining</small></td>
          <td>{price}</td>
          <td><span className={`history-status history-status-${order.status.toLowerCase()}`}>{order.status}</span>
            {order.status === "RECONCILIATION_REQUIRED" && <small>Reservation retained; server-side review required.</small>}
          </td>
          <td>{displayTimestamp(order.createdAt)}<small>Updated {displayTimestamp(order.updatedAt)}</small></td>
          <td>{terminal.length > 0 ? terminal.map((item) => <small key={item}>{item}</small>) : "—"}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function TradeHistoryTable({ trades }: Readonly<{ trades: readonly TradeHistoryItem[] }>) {
  return <div className="history-table-scroll">
    <table className="history-table" aria-label="Executed trades">
      <thead><tr><th>Execution</th><th>Order</th><th>Instrument</th><th>Side</th><th>Quantity</th><th>Execution price</th><th>Gross value</th><th>Executed at</th></tr></thead>
      <tbody>{trades.map((trade) => <tr key={trade.id}>
        <th scope="row"><code>{trade.id}</code><small>Fill {trade.fillSequence}</small></th>
        <td><code>{trade.orderId}</code></td>
        <td>{trade.exchange} · {trade.symbol}</td>
        <td><span className={`history-side history-side-${trade.side.toLowerCase()}`}>{trade.side}</span></td>
        <td>{trade.quantity}</td>
        <td>{formatInrFromPaise(trade.executionPricePaise)}</td>
        <td>{formatInrFromPaise(trade.grossValuePaise)}</td>
        <td>{displayTimestamp(trade.executedAt)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function HistoryPage() {
  const [tab, setTab] = useState<HistoryTab>("orders");
  const [draft, setDraft] = useState<DraftFilters>(EMPTY_FILTERS);
  const [filters, setFilters] = useState<HistoryFilters>({});
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<LoadState<OrderHistoryItem | TradeHistoryItem>>({ status: "loading" });

  const refresh = useCallback(() => setRetry((value) => value + 1), []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({ status: "loading" });
    const request = tab === "orders"
      ? fetchOrderHistory(page, filters, fetch, controller.signal)
      : fetchTradeHistory(page, filters, fetch, controller.signal);
    void request.then((result) => {
      if (active) setState({ status: "loaded", result });
    }).catch((error: unknown) => {
      if (active) setState({ status: "error", message: apiMessage(error) });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [filters, page, retry, tab]);

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setFilters(selectedFilters(draft, tab));
  }

  function changeTab(nextTab: HistoryTab) {
    setTab(nextTab);
    setPage(1);
    if (nextTab === "trades") {
      setFilters((current) => {
        const tradeFilters = { ...current };
        delete tradeFilters.orderType;
        delete tradeFilters.status;
        return tradeFilters;
      });
    }
  }

  const loaded = state.status === "loaded" ? state.result : null;
  const orders = tab === "orders" && loaded ? loaded.items as readonly OrderHistoryItem[] : [];
  const trades = tab === "trades" && loaded ? loaded.items as readonly TradeHistoryItem[] : [];

  return <React.Fragment><section className="history-page" aria-labelledby="history-title">
    <header className="history-heading">
      <div><p className="eyebrow">Paper trading · NSE &amp; BSE</p><h1 id="history-title">History</h1></div>
      <button className="button button-secondary" type="button" onClick={refresh} disabled={state.status === "loading"}>Refresh</button>
    </header>
    <div className="history-tabs" role="tablist" aria-label="History type">
      <button type="button" role="tab" aria-selected={tab === "orders"} className={tab === "orders" ? "history-tab history-tab-active" : "history-tab"} onClick={() => changeTab("orders")}>Order history</button>
      <button type="button" role="tab" aria-selected={tab === "trades"} className={tab === "trades" ? "history-tab history-tab-active" : "history-tab"} onClick={() => changeTab("trades")}>Executed trades</button>
    </div>
    <p className="history-explainer">{tab === "orders"
      ? "Orders record requests and their lifecycle. A filled order is not shown here as an execution unless a persisted trade record exists. Orders held for reconciliation retain reservations and require server-side review."
      : "Only persisted executions are shown. Pending, cancelled, expired, rejected, and reconciliation-required orders are not trades; fees, taxes, and profit or loss are not calculated here."}</p>

    <form className="history-filters" onSubmit={applyFilters}>
      <div className="history-field"><label htmlFor="history-exchange">Exchange</label><select id="history-exchange" value={draft.exchange} onChange={(event) => setDraft({ ...draft, exchange: event.target.value })}><option value="ALL">All exchanges</option><option value="NSE">NSE</option><option value="BSE">BSE</option></select></div>
      <div className="history-field"><label htmlFor="history-symbol">Symbol</label><input id="history-symbol" value={draft.symbol} maxLength={32} onChange={(event) => setDraft({ ...draft, symbol: event.target.value })} placeholder="e.g. RELIANCE" /></div>
      <div className="history-field"><label htmlFor="history-side">Side</label><select id="history-side" value={draft.side} onChange={(event) => setDraft({ ...draft, side: event.target.value })}><option value="ALL">Buy and sell</option><option value="BUY">BUY</option><option value="SELL">SELL</option></select></div>
      {tab === "orders" && <>
        <div className="history-field"><label htmlFor="history-order-type">Order type</label><select id="history-order-type" value={draft.orderType} onChange={(event) => setDraft({ ...draft, orderType: event.target.value })}><option value="ALL">All types</option><option value="MARKET">MARKET</option><option value="LIMIT">LIMIT</option><option value="STOP_LOSS">STOP_LOSS</option></select></div>
        <div className="history-field"><label htmlFor="history-status">Status</label><select id="history-status" value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value })}><option value="ALL">All statuses</option><option value="PENDING">PENDING</option><option value="PARTIALLY_FILLED">PARTIALLY_FILLED</option><option value="FILLED">FILLED</option><option value="CANCELLED">CANCELLED</option><option value="EXPIRED">EXPIRED</option><option value="REJECTED">REJECTED</option><option value="RECONCILIATION_REQUIRED">RECONCILIATION_REQUIRED</option></select></div>
      </>}
      <div className="history-field"><label htmlFor="history-from">From date</label><input id="history-from" type="date" value={draft.from} onChange={(event) => setDraft({ ...draft, from: event.target.value })} /></div>
      <div className="history-field"><label htmlFor="history-to">To date</label><input id="history-to" type="date" value={draft.to} onChange={(event) => setDraft({ ...draft, to: event.target.value })} /></div>
      <button className="button button-primary" type="submit">Apply filters</button>
    </form>

    <section className="history-results" aria-live="polite" aria-busy={state.status === "loading"}>
      {state.status === "loading" && <p className="history-message" role="status">Loading {tab === "orders" ? "order" : "trade"} history…</p>}
      {state.status === "error" && <div className="history-error" role="alert"><p>{state.message}</p><button className="button button-secondary" type="button" onClick={refresh}>Try again</button></div>}
      {state.status === "loaded" && loaded && loaded.totalItems === 0 && <p className="history-empty">{tab === "orders"
        ? "No orders match these filters. Orders are separate from executions."
        : "No executed trades match these filters. Order requests without persisted executions are not included."}</p>}
      {state.status === "loaded" && loaded && loaded.totalItems > 0 && <>
        {tab === "orders" ? <OrderHistoryTable orders={orders} /> : <TradeHistoryTable trades={trades} />}
        <nav className="history-pagination" aria-label="History pagination">
          <button className="button button-secondary" type="button" onClick={() => setPage((value) => Math.max(1, value - 1))} disabled={page <= 1}>Previous</button>
          <span>Page {loaded.page} of {loaded.totalPages} · {loaded.totalItems} {tab === "orders" ? "orders" : "executions"}</span>
          <button className="button button-secondary" type="button" onClick={() => setPage((value) => Math.min(loaded.totalPages, value + 1))} disabled={page >= loaded.totalPages}>Next</button>
        </nav>
      </>}
    </section>
  </section></React.Fragment>;
}
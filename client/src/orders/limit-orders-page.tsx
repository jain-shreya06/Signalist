import React, { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAuth } from "../auth/session-context";
import {
  cancelOrder,
  createOrderIdempotencyKey,
  fetchOrders,
  LimitOrderApiError,
  normalizeLimitOrderInstrument,
  parseRupeesToPaise,
  submitLimitOrder,
  submitBracketOrder,
  submitStopLossOrder,
  LIMIT_ORDER_EXCHANGES,
  type LimitOrder,
} from "./limit-orders-api";
import { formatInrFromPaise } from "../portfolio/portfolio-api";
import { MarketOrderPanel } from "./market-order-panel";
import {
  clearOrderRetryKey,
  getOrCreateOrderRetryKey,
  isDefinitiveOrderRejection,
} from "./order-retry-storage";

function apiMessage(error: unknown): string {
  if (!(error instanceof LimitOrderApiError)) return "We couldn't complete the request. Please try again.";
  switch (error.code) {
    case "unsupported_bracket_entry_side": return "SELL-entry brackets are unavailable because safe short-position and BUY-exit reservations are not implemented.";
    case "insufficient_virtual_cash": return "There isn't enough available virtual cash for this BUY entry.";
    case "insufficient_position_quantity": return "There aren't enough unreserved shares for this SELL order.";
    case "unsupported_stop_loss_side": return "BUY stop-loss orders are unavailable because the stop price cannot safely bound a market-style order's maximum execution exposure.";
    case "order_outcome_unknown": return "The order result is unknown. Retry with the same details to safely check the original request.";
    case "request_in_progress": return "This order request is still being processed. Please wait before retrying.";
    case "order_not_cancellable": return "This order is no longer open and cannot be cancelled.";
    case "network_error": return "The connection was interrupted. Retry the same order details to use the same request key.";
    case "unauthorized": return "Your session has expired. Sign in again to manage orders.";
    case "invalid_response": return "The server returned an unsupported or invalid order. No orders were hidden; refresh later or contact support.";
    default: return "We couldn't complete the request. Please review the order and try again.";
  }
}

function displayPrice(order: LimitOrder): string {
  const price = order.orderType === "STOP_LOSS" ? order.stopPricePaise : order.limitPricePaise;
  return price === null ? "—" : formatInrFromPaise(price);
}

function monitoringLabel(order: LimitOrder): string | null {
  if (
    order.status !== "PENDING" ||
    (order.orderType !== "LIMIT" && order.orderType !== "STOP_LOSS") ||
    order.bracketRole !== null
  ) return null;
  switch (order.conditionalMonitoringStatus) {
    case "worker_disabled": return "Automatic evaluation is disabled";
    case "provider_unavailable": return "Market-data provider unavailable or unverified";
    case "provider_disconnected": return "Provider disconnected; evaluation paused";
    case "not_currently_subscribed": return "Not currently subscribed; not being evaluated automatically";
    case "waiting_for_fresh_quote": return "Waiting for a fresh real-time quote";
    case "fresh_data_available": return "Fresh event available; execution eligibility is checked again";
    case "status_unavailable":
    case "not_applicable":
      return "Monitoring status unavailable; assume not monitored";
  }
}

export function orderActionLabel(order: LimitOrder): string | null {
  if ((order.bracketRole === "TAKE_PROFIT" || order.bracketRole === "STOP_LOSS") && order.bracketActive === false) {
    return order.status === "PENDING" ? "Inactive — cancel entry" : "—";
  }
  if (order.orderType === "STOP_LOSS") return order.status === "PENDING" ? null : "—";
  return order.orderType === "LIMIT" && order.status === "PENDING" ? null : "—";
}

export function LimitOrderRows({
  orders,
  cancellingId,
  onCancel,
}: Readonly<{
  orders: readonly LimitOrder[];
  cancellingId: string | null;
  onCancel: (order: LimitOrder) => void;
}>) {
  return (
    <React.Fragment>
      <tbody>{orders.map((order) => {
        const actionLabel = orderActionLabel(order);
        return (
          <tr key={order.id}>
            <th scope="row">{order.exchange} · {order.symbol}</th>
            <td>{order.side}</td><td>
              {order.orderType}{order.bracketRole ? ` · ${order.bracketRole}` : ""}
              {order.bracketId !== null && <small className="limit-order-bracket-id">Bracket {order.bracketId.slice(-6)}</small>}
            </td><td>{order.quantity}</td><td>{displayPrice(order)}</td>
            <td><span className={`limit-order-status limit-order-status-${order.status.toLowerCase()}`}>{order.status}{orderActionLabel(order) === "Inactive — cancel entry" ? " · INACTIVE" : ""}</span>
              {order.status === "RECONCILIATION_REQUIRED" && <small className="limit-order-reconciliation-note">Reservation retained · server-side review required</small>}
              {monitoringLabel(order) && <small className="limit-order-reconciliation-note">{monitoringLabel(order)}</small>}
            </td>
            <td>{actionLabel === null
              ? <button className="limit-order-cancel" type="button" onClick={() => onCancel(order)} disabled={cancellingId !== null}>{cancellingId === order.id ? "Cancelling…" : "Cancel"}</button>
              : actionLabel}</td>
          </tr>
        );
      })}</tbody>
    </React.Fragment>
  );
}

export function LimitOrdersPage() {
  const { state: authState } = useAuth();
  const [orders, setOrders] = useState<LimitOrder[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [exchange, setExchange] = useState<(typeof LIMIT_ORDER_EXCHANGES)[number]>("NSE");
  const [symbol, setSymbol] = useState("");
  const [side, setSide] = useState<"BUY" | "SELL">("BUY");
  const [orderType, setOrderType] = useState<"LIMIT" | "STOP_LOSS" | "BRACKET">("LIMIT");
  const [quantity, setQuantity] = useState("");
  const [limitPrice, setLimitPrice] = useState("");
  const [takeProfitPrice, setTakeProfitPrice] = useState("");
  const [stopPrice, setStopPrice] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const submitting = useRef(false);

  const loadOrders = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    setLoadError("");
    try {
      setOrders(await fetchOrders());
    } catch (error) {
      setLoadError(apiMessage(error));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting.current) return;
    setFormError("");
    setNotice("");
    const instrument = normalizeLimitOrderInstrument({ exchange, symbol });
    const parsedQuantity = /^\d+$/.test(quantity) ? Number(quantity) : Number.NaN;
    const pricePaise = parseRupeesToPaise(limitPrice);
    if (!instrument) {
      setFormError("Enter a valid NSE or BSE stock symbol.");
      return;
    }
    if (!Number.isSafeInteger(parsedQuantity) || parsedQuantity <= 0) {
      setFormError("Quantity must be a positive whole number of shares.");
      return;
    }
    const takeProfitPaise = orderType === "BRACKET" ? parseRupeesToPaise(takeProfitPrice) : null;
    const stopPricePaise = orderType === "BRACKET" ? parseRupeesToPaise(stopPrice) : null;
    if (pricePaise === null || (orderType === "BRACKET" && (takeProfitPaise === null || stopPricePaise === null))) {
      setFormError("Enter positive INR prices with no more than two decimal places.");
      return;
    }
    if (orderType === "BRACKET" && (takeProfitPaise! <= pricePaise || stopPricePaise! >= pricePaise)) {
      setFormError("For a BUY-entry bracket, take-profit must be above the entry limit and stop-loss below it.");
      return;
    }
    let orderExpiry: string | undefined;
    if (expiresAt !== "") {
      const expiryDate = new Date(expiresAt);
      if (!Number.isSafeInteger(expiryDate.getTime()) || expiryDate.getTime() <= Date.now()) {
        setFormError("Expiry must be a valid future date and time.");
        return;
      }
      orderExpiry = expiryDate.toISOString();
    }
    const request = orderType === "LIMIT"
      ? { orderType, exchange: instrument.exchange, symbol: instrument.symbol, side, quantity: parsedQuantity, limitPricePaise: pricePaise, ...(orderExpiry === undefined ? {} : { expiresAt: orderExpiry }) }
      : orderType === "STOP_LOSS"
        ? { orderType, exchange: instrument.exchange, symbol: instrument.symbol, side: "SELL" as const, quantity: parsedQuantity, stopPricePaise: pricePaise, ...(orderExpiry === undefined ? {} : { expiresAt: orderExpiry }) }
        : { orderType, exchange: instrument.exchange, symbol: instrument.symbol, side: "BUY" as const, quantity: parsedQuantity, entryLimitPricePaise: pricePaise, takeProfitPricePaise: takeProfitPaise!, stopPricePaise: stopPricePaise!, ...(orderExpiry === undefined ? {} : { expiresAt: orderExpiry }) };
    const fingerprint = JSON.stringify(request);
    if (authState.status !== "authenticated") {
      setFormError("Your session could not be verified. Sign in again before submitting an order.");
      return;
    }
    const retryKey = await getOrCreateOrderRetryKey(
      authState.user.id,
      fingerprint,
      createOrderIdempotencyKey,
    );
    if (retryKey.kind !== "ready") {
      setFormError("The browser couldn't safely preserve and coordinate this order's retry key. No order was submitted; enable browser storage and cross-tab locking, then try again.");
      return;
    }
    submitting.current = true;
    setIsSubmitting(true);
    try {
      const result = request.orderType === "LIMIT"
        ? await submitLimitOrder(request, retryKey.key)
        : request.orderType === "STOP_LOSS"
          ? await submitStopLossOrder({
            exchange: request.exchange,
            symbol: request.symbol,
            quantity: request.quantity,
            stopPricePaise: request.stopPricePaise,
            ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
          }, retryKey.key)
          : await submitBracketOrder({
            exchange: request.exchange,
            symbol: request.symbol,
            quantity: request.quantity,
            entryLimitPricePaise: request.entryLimitPricePaise,
            takeProfitPricePaise: request.takeProfitPricePaise,
            stopPricePaise: request.stopPricePaise,
            ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
          }, retryKey.key);
      const retryKeyCleared = clearOrderRetryKey(authState.user.id, fingerprint, retryKey.key);
      const retryKeyWarning = retryKeyCleared
        ? ""
        : " The saved retry key could not be cleared; retrying the same details will retrieve this original order.";
      setNotice(orderType === "BRACKET"
        ? result.replayed
          ? `Your original bracket is still on record; its two exits remain inactive.${retryKeyWarning}`
          : `Bracket created. Only the BUY entry is reserved; exit orders remain inactive. Entry execution, activation, and OCO are not available yet.${retryKeyWarning}`
        : result.replayed
          ? `Your original ${orderType === "LIMIT" ? "limit" : "stop-loss"} order is still on record.${retryKeyWarning}`
          : orderType === "LIMIT"
            ? `Limit order submitted and reserved.${retryKeyWarning}`
            : `SELL stop-loss order submitted; shares are reserved. Its threshold will not be evaluated or executed automatically yet.${retryKeyWarning}`);
      if (retryKeyCleared) {
        setSymbol("");
        setQuantity("");
        setLimitPrice("");
        setTakeProfitPrice("");
        setStopPrice("");
        setExpiresAt("");
      }
      await loadOrders();
    } catch (error) {
      const retryKeyCleared = !(
        error instanceof LimitOrderApiError &&
        isDefinitiveOrderRejection(error.status, error.code)
      ) || clearOrderRetryKey(authState.user.id, fingerprint, retryKey.key);
      setFormError(retryKeyCleared
        ? apiMessage(error)
        : `${apiMessage(error)} The rejected order's saved retry key could not be cleared.`);
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  }

  async function handleCancel(order: LimitOrder): Promise<void> {
    setCancellingId(order.id);
    setFormError("");
    setNotice("");
    try {
      const status = await cancelOrder(order.id);
      setNotice(status === "CANCELLED"
        ? "The order was cancelled and its reservation released."
        : "The order expired and its reservation was released.");
      await loadOrders();
    } catch (error) {
      setFormError(apiMessage(error));
    } finally {
      setCancellingId(null);
    }
  }

  return (
    <React.Fragment>
    <section className="limit-orders-page" aria-labelledby="limit-orders-title">
      <header className="limit-orders-heading">
        <div><p className="eyebrow">Virtual trading · NSE &amp; BSE</p><h1 id="limit-orders-title">Orders</h1></div>
        <p>Limit prices and stop prices do not guarantee a fill. Orders remain paper-only and are not sent to an exchange.</p>
      </header>

      {(formError || loadError) && <p className="limit-orders-message limit-orders-error" role="alert">{formError || loadError}</p>}
      {notice && <p className="limit-orders-message limit-orders-success" role="status">{notice}</p>}

      <MarketOrderPanel />

      <section className="limit-order-form-panel" aria-labelledby="new-limit-order-title">
        <h2 id="new-limit-order-title">Place an order</h2>
        <form className="limit-order-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div className="limit-order-field">
            <label htmlFor="limit-order-type">Order type</label>
            <select id="limit-order-type" value={orderType} onChange={(event) => {
              const nextType = event.target.value as typeof orderType;
              setOrderType(nextType);
              if (nextType === "STOP_LOSS") setSide("SELL");
              if (nextType === "BRACKET") setSide("BUY");
            }} disabled={isSubmitting}>
              <option value="LIMIT">Limit order</option><option value="STOP_LOSS">Stop-loss order</option><option value="BRACKET">Bracket order</option>
            </select>
          </div>
          <div className="limit-order-field">
            <label htmlFor="limit-order-exchange">Exchange</label>
            <select id="limit-order-exchange" value={exchange} onChange={(event) => setExchange(event.target.value as typeof exchange)} disabled={isSubmitting}>
              {LIMIT_ORDER_EXCHANGES.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>
          <div className="limit-order-field">
            <label htmlFor="limit-order-symbol">Stock symbol</label>
            <input id="limit-order-symbol" value={symbol} onChange={(event) => setSymbol(event.target.value)} autoComplete="off" placeholder="e.g. RELIANCE" disabled={isSubmitting} required />
          </div>
          <div className="limit-order-field">
            <label htmlFor="limit-order-side">Side</label>
            <select id="limit-order-side" value={side} onChange={(event) => setSide(event.target.value as typeof side)} disabled={isSubmitting}>
              {orderType === "STOP_LOSS"
                ? <option value="SELL">SELL (only supported side)</option>
                : orderType === "BRACKET"
                  ? <option value="BUY">BUY (only supported entry)</option>
                : <><option value="BUY">BUY</option><option value="SELL">SELL</option></>}
            </select>
          </div>
          <div className="limit-order-field">
            <label htmlFor="limit-order-quantity">Quantity (whole shares)</label>
            <input id="limit-order-quantity" inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value)} placeholder="1" disabled={isSubmitting} required />
          </div>
          <div className="limit-order-field">
            <label htmlFor="limit-order-price">{orderType === "LIMIT" ? "Limit price" : orderType === "BRACKET" ? "Entry limit price" : "Stop price"} (INR per share)</label>
            <input id="limit-order-price" inputMode="decimal" value={limitPrice} onChange={(event) => setLimitPrice(event.target.value)} placeholder="e.g. 125.50" disabled={isSubmitting} required />
          </div>
          {orderType === "BRACKET" && <>
            <div className="limit-order-field">
              <label htmlFor="bracket-take-profit">Take-profit limit (INR per share)</label>
              <input id="bracket-take-profit" inputMode="decimal" value={takeProfitPrice} onChange={(event) => setTakeProfitPrice(event.target.value)} placeholder="e.g. 135.00" disabled={isSubmitting} required />
            </div>
            <div className="limit-order-field">
              <label htmlFor="bracket-stop-price">Stop-loss threshold (INR per share)</label>
              <input id="bracket-stop-price" inputMode="decimal" value={stopPrice} onChange={(event) => setStopPrice(event.target.value)} placeholder="e.g. 120.00" disabled={isSubmitting} required />
            </div>
          </>}
          <div className="limit-order-field">
            <label htmlFor="order-expiry">Expiry (optional)</label>
            <input id="order-expiry" type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} disabled={isSubmitting} />
          </div>
          <button className="button button-primary" type="submit" disabled={isSubmitting}>{isSubmitting ? "Submitting…" : orderType === "LIMIT" ? "Submit limit order" : orderType === "STOP_LOSS" ? "Submit stop-loss order" : "Submit bracket"}</button>
        </form>
        <p className="limit-orders-disclaimer">{orderType === "LIMIT"
          ? "BUY limit orders reserve their maximum order value; SELL limit orders reserve shares. No live quote is required or implied."
          : orderType === "STOP_LOSS"
            ? "The stop price is only a trigger threshold, not a guaranteed execution price. Standalone SELL stop-loss evaluation is conditional on the enabled background worker and verified market-data/session/transaction prerequisites; these are not currently established. SELL orders reserve unreserved shares; BUY stop-loss orders are unsupported because their maximum market-style exposure cannot be bounded safely."
            : "Only BUY-entry brackets are supported. The entry is a cash-reserved LIMIT order; take-profit and stop-loss children are linked but inactive and do not reserve shares. Parent-fill activation, trigger evaluation, OCO cancellation, fills, and partial fills are not implemented."}</p>
        <p className="limit-orders-disclaimer">Standalone LIMIT and SELL STOP_LOSS evaluation depends on the worker, provider evidence, an authoritative exchange calendar, and MongoDB transactions. The worker is disabled by default and automatic processing is not guaranteed. Symbol syntax does not confirm exchange listing or eligibility.</p>
      </section>

      <section className="limit-order-list-panel" aria-labelledby="existing-orders-title">
        <header className="limit-order-list-heading"><h2 id="existing-orders-title">Your orders</h2><button className="button button-secondary" type="button" onClick={() => void loadOrders()} disabled={isLoading}>Refresh</button></header>
        {isLoading ? <p className="limit-orders-empty" role="status">Loading your orders…</p> : null}
        {!isLoading && loadError ? <p className="limit-orders-empty">Orders could not be loaded.</p> : null}
        {!isLoading && !loadError && orders.length === 0 ? <p className="limit-orders-empty">No orders yet. Limit orders you submit will appear here.</p> : null}
        {!isLoading && !loadError && orders.length > 0 ? (
          <div className="limit-order-table-scroll">
            <table className="limit-order-table">
              <thead><tr><th>Instrument</th><th>Side</th><th>Type</th><th>Quantity</th><th>Limit / stop threshold</th><th>Status</th><th>Action</th></tr></thead>
              <LimitOrderRows orders={orders} cancellingId={cancellingId} onCancel={(order) => { void handleCancel(order); }} />
            </table>
          </div>
        ) : null}
      </section>
    </section>
    </React.Fragment>
  );
}

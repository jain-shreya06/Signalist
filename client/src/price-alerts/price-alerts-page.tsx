import React, { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { normalizeInstrumentIdentity } from "../market-data/market-data-api";
import { parseRupeesToPaise } from "../orders/limit-orders-api";
import {
  createPriceAlertIdempotencyKey,
  priceAlertsApi,
  PriceAlertApiError,
  type PriceAlert,
  type PriceAlertCondition,
  type PriceAlertInput,
} from "./price-alerts-api";

type AlertForm = Readonly<{
  exchange: "NSE" | "BSE";
  symbol: string;
  condition: PriceAlertCondition;
  threshold: string;
  label: string;
}>;

const EMPTY_FORM: AlertForm = { exchange: "NSE", symbol: "", condition: "ABOVE", threshold: "", label: "" };

function amountInput(paise: number): string {
  const exact = BigInt(paise);
  const rupees = exact / 100n;
  const fraction = String(exact % 100n).padStart(2, "0");
  return `${rupees}.${fraction}`;
}

function formatInr(paise: number): string {
  const exact = BigInt(paise);
  const rupees = exact / 100n;
  const fraction = String(exact % 100n).padStart(2, "0");
  return `₹${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(rupees)}.${fraction}`;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(value));
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  unauthorized: "Your session has expired. Sign in again to manage price alerts.",
  invalid_request: "Check the supplied alert fields and try again.",
  invalid_instrument: "Enter a valid NSE or BSE symbol.",
  invalid_condition: "Choose Above or Below.",
  invalid_threshold: "Enter a positive price with no more than two decimal places.",
  invalid_label: "Use a label between 1 and 120 printable characters, or leave it blank.",
  invalid_idempotency_key: "The create request could not be safely identified. Please try again.",
  idempotency_conflict: "This request key was already used for a different alert. Submit again to create a fresh request.",
  invalid_price_alert_transition: "This alert can no longer be changed in its current state. Refresh and try again.",
  price_alert_not_found: "That alert is no longer available. Refresh and try again.",
  price_alert_unavailable: "Price alerts are temporarily unavailable. Please retry.",
  network_error: "The server could not be reached. Check your connection and retry.",
  invalid_response: "The server returned an invalid price alert response.",
};

function errorMessage(error: unknown): string {
  if (error instanceof PriceAlertApiError) return ERROR_MESSAGES[error.code] ?? ERROR_MESSAGES.price_alert_unavailable!;
  return ERROR_MESSAGES.price_alert_unavailable!;
}

function toInput(form: AlertForm): PriceAlertInput | null {
  const instrument = normalizeInstrumentIdentity({ exchange: form.exchange, symbol: form.symbol });
  const thresholdPaise = parseRupeesToPaise(form.threshold);
  if (!instrument || thresholdPaise === null) return null;
  const label = form.label.trim();
  if (label.length > 120 || /[\u0000-\u001f\u007f]/.test(label)) return null;
  return {
    ...instrument,
    condition: form.condition,
    thresholdPaise,
    ...(label ? { label } : {}),
  };
}

export function PriceAlertsPage() {
  const [form, setForm] = useState<AlertForm>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<readonly PriceAlert[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [loadStatus, setLoadStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const createAttempt = useRef<{ fingerprint: string; key: string } | null>(null);

  const load = useCallback(async (requestedPage: number) => {
    setLoadStatus("loading");
    setError(null);
    try {
      const result = await priceAlertsApi.list(requestedPage);
      setAlerts(result.alerts);
      setTotalPages(result.totalPages);
      setLoadStatus("loaded");
    } catch (loadError) {
      setError(errorMessage(loadError));
      setLoadStatus("error");
    }
  }, []);

  useEffect(() => {
    void load(page);
  }, [load, page]);

  useEffect(() => {
    const refresh = () => { void load(page); };
    window.addEventListener("signalist:price-alerts-updated", refresh);
    window.addEventListener("signalist:realtime-resync", refresh);
    return () => {
      window.removeEventListener("signalist:price-alerts-updated", refresh);
      window.removeEventListener("signalist:realtime-resync", refresh);
    };
  }, [load, page]);

  function updateForm(field: keyof AlertForm, value: string): void {
    setForm((current) => ({ ...current, [field]: value }));
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const input = toInput(form);
    if (!input) {
      setError("Enter a valid NSE or BSE symbol and a positive INR threshold with at most two decimal places.");
      return;
    }
    setBusy(true);
    try {
      if (editingId) {
        await priceAlertsApi.update(editingId, input);
        setEditingId(null);
        setNotice("Price alert configuration updated.");
      } else {
        const fingerprint = JSON.stringify(input);
        if (!createAttempt.current || createAttempt.current.fingerprint !== fingerprint) {
          createAttempt.current = { fingerprint, key: createPriceAlertIdempotencyKey() };
        }
        const result = await priceAlertsApi.create(input, createAttempt.current.key);
        createAttempt.current = null;
        setNotice(result.replayed ? "This alert had already been saved; the original was restored." : "Price alert saved.");
        setForm(EMPTY_FORM);
        if (page !== 1) setPage(1);
      }
      await load(editingId ? page : 1);
    } catch (submitError) {
      setError(errorMessage(submitError));
    } finally {
      setBusy(false);
    }
  }

  function beginEdit(alert: PriceAlert): void {
    setEditingId(alert.id);
    setForm({
      exchange: alert.exchange,
      symbol: alert.symbol,
      condition: alert.condition,
      threshold: amountInput(alert.thresholdPaise),
      label: alert.label ?? "",
    });
    setError(null);
    setNotice(null);
  }

  async function mutate(alert: PriceAlert, action: "disable" | "enable" | "cancel"): Promise<void> {
    if (action === "cancel" && !window.confirm(`Cancel the ${alert.exchange}:${alert.symbol} price alert? This cannot be undone.`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (action === "disable") await priceAlertsApi.disable(alert.id);
      else if (action === "enable") await priceAlertsApi.enable(alert.id);
      else await priceAlertsApi.cancel(alert.id);
      setNotice(action === "cancel" ? "Price alert cancelled." : action === "disable" ? "Price alert disabled." : "Price alert enabled.");
      await load(page);
    } catch (mutationError) {
      setError(errorMessage(mutationError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <React.Fragment><section className="price-alerts-page" aria-labelledby="price-alerts-title">
      <header className="price-alerts-heading">
        <div><p className="eyebrow">Personal market conditions</p><h1 id="price-alerts-title">Price Alerts</h1></div>
        <p>Alerts are evaluated only from accepted market events when the background worker and verified market-data/session prerequisites are available. The worker is disabled by default; automatic monitoring is not guaranteed.</p>
      </header>

      {error && <p className="price-alert-message price-alert-error" role="alert">{error}</p>}
      {notice && <p className="price-alert-message price-alert-success" role="status">{notice}</p>}

      <section className="price-alert-form-panel" aria-labelledby="price-alert-form-title">
        <h2 id="price-alert-form-title">{editingId ? "Edit alert" : "Create an alert"}</h2>
        <form className="price-alert-form" onSubmit={(event) => void submit(event)}>
          <div className="price-alert-field">
            <label htmlFor="price-alert-exchange">Exchange</label>
            <select id="price-alert-exchange" value={form.exchange} onChange={(event) => updateForm("exchange", event.target.value)} disabled={busy}>
              <option value="NSE">NSE</option><option value="BSE">BSE</option>
            </select>
          </div>
          <div className="price-alert-field">
            <label htmlFor="price-alert-symbol">Trading symbol</label>
            <input id="price-alert-symbol" value={form.symbol} maxLength={30} autoComplete="off" placeholder="e.g. RELIANCE" onChange={(event) => updateForm("symbol", event.target.value)} disabled={busy} required />
          </div>
          <div className="price-alert-field">
            <label htmlFor="price-alert-condition">Condition</label>
            <select id="price-alert-condition" value={form.condition} onChange={(event) => updateForm("condition", event.target.value)} disabled={busy}>
              <option value="ABOVE">Above or equal to</option><option value="BELOW">Below or equal to</option>
            </select>
          </div>
          <div className="price-alert-field">
            <label htmlFor="price-alert-threshold">Threshold (INR)</label>
            <input id="price-alert-threshold" type="text" inputMode="decimal" autoComplete="off" value={form.threshold} placeholder="e.g. 2,500.00" onChange={(event) => updateForm("threshold", event.target.value.replaceAll(",", ""))} disabled={busy} required />
          </div>
          <div className="price-alert-field price-alert-label-field">
            <label htmlFor="price-alert-label">Label (optional)</label>
            <input id="price-alert-label" value={form.label} maxLength={120} placeholder="e.g. Review before results" onChange={(event) => updateForm("label", event.target.value)} disabled={busy} />
          </div>
          <div className="price-alert-form-actions">
            <button className="button button-primary" type="submit" disabled={busy}>{busy ? "Saving…" : editingId ? "Save changes" : "Create alert"}</button>
            {editingId && <button className="button button-secondary" type="button" disabled={busy} onClick={() => { setEditingId(null); setForm(EMPTY_FORM); }}>Stop editing</button>}
          </div>
        </form>
      </section>

      <section className="price-alert-list-panel" aria-labelledby="price-alert-list-title" aria-busy={loadStatus === "loading"}>
        <div className="price-alert-list-heading">
          <h2 id="price-alert-list-title">Your alerts</h2>
          <button className="button button-secondary" type="button" onClick={() => void load(page)} disabled={busy || loadStatus === "loading"}>Refresh</button>
        </div>
        {loadStatus === "loading" && <p className="price-alert-state" role="status">Loading your alerts…</p>}
        {loadStatus === "error" && <div className="price-alert-inline-error" role="alert"><p>{error}</p><button className="button button-secondary" type="button" onClick={() => void load(page)}>Try again</button></div>}
        {loadStatus === "loaded" && alerts.length === 0 && <p className="price-alert-state">No price alerts yet. Your saved alerts will not monitor live prices during this phase.</p>}
        {loadStatus === "loaded" && alerts.length > 0 && <ul className="price-alert-list">
          {alerts.map((alert) => <li className="price-alert-card" key={alert.id}>
            <div className="price-alert-card-heading">
              <div><span className="price-alert-exchange">{alert.exchange}</span><strong>{alert.symbol}</strong>{alert.label && <small>{alert.label}</small>}</div>
              <span className={`price-alert-status price-alert-status-${alert.status.toLowerCase()}`}>{alert.status}</span>
            </div>
            <p className="price-alert-condition">{alert.condition === "ABOVE" ? "At or above" : "At or below"} <strong>{formatInr(alert.thresholdPaise)}</strong></p>
            <p className="price-alert-date">Created {formatDate(alert.createdAt)}</p>
            {alert.status === "TRIGGERED" && alert.triggeredAt && alert.triggeredPricePaise !== null && <p className="price-alert-trigger">Observed at {formatInr(alert.triggeredPricePaise)} on {formatDate(alert.triggeredAt)}</p>}
            {alert.status === "CANCELLED" && <p className="price-alert-date">Cancelled alerts are terminal; create a new alert to watch this condition again.</p>}
            <div className="price-alert-actions">
              {(alert.status === "ACTIVE" || alert.status === "DISABLED") && <button className="button button-secondary" type="button" disabled={busy} onClick={() => beginEdit(alert)}>Edit</button>}
              {alert.status === "ACTIVE" && <button className="button button-secondary" type="button" disabled={busy} onClick={() => void mutate(alert, "disable")}>Disable</button>}
              {alert.status === "DISABLED" && <button className="button button-secondary" type="button" disabled={busy} onClick={() => void mutate(alert, "enable")}>Re-enable</button>}
              {(alert.status === "ACTIVE" || alert.status === "DISABLED") && <button className="button button-danger" type="button" disabled={busy} onClick={() => void mutate(alert, "cancel")}>Cancel alert</button>}
            </div>
          </li>)}
        </ul>}
        {loadStatus === "loaded" && totalPages > 1 && <div className="price-alert-pagination" aria-label="Price alert pages">
          <button className="button button-secondary" type="button" disabled={page <= 1 || busy} onClick={() => setPage((current) => current - 1)}>Previous</button>
          <span>Page {page} of {totalPages}</span>
          <button className="button button-secondary" type="button" disabled={page >= totalPages || busy} onClick={() => setPage((current) => current + 1)}>Next</button>
        </div>}
      </section>
      <p className="price-alert-disclaimer">Conditions are saved in INR paise against an exchange-specific symbol. This page does not display market prices, execute trades, or promise live monitoring or notifications.</p>
    </section></React.Fragment>
  );
}

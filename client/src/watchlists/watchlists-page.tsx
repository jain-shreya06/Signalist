import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { formatInrFromPaise } from "../portfolio/portfolio-api";
import { formatMarketTimestamp } from "../market-data/market-data-api";
import {
  useRealtimeOptional,
  type MarketDataRealtimeEvent,
  type RealtimeConnectionStatus,
} from "../realtime/realtime-provider";
import type { InstrumentIdentity } from "../../../server/src/domain/market-data/market-data.types";
import type { MarketDataAvailabilityPayload } from "../../../server/src/realtime/realtime-contracts";
import { REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET } from "../../../server/src/realtime/realtime-contracts";
import {
  normalizeWatchlistIdentity,
  WATCHLIST_EXCHANGES,
  watchlistApi,
  type WatchlistExchange,
  type WatchlistInstrument,
} from "./watchlists-api";
import { WatchlistsController } from "./watchlists-controller";

type RowQuoteStatus = "loading" | "unavailable" | "unsupported" | "subscription_limit";
type RowQuote = Readonly<{
  event: MarketDataRealtimeEvent;
  connectionEpoch: number | null;
}>;

function identityKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function WatchlistsPage({ controller: providedController }: Readonly<{ controller?: WatchlistsController }> = {}) {
  const [controller] = useState(() => providedController ?? new WatchlistsController(watchlistApi));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const { status: realtimeStatus, marketDataStatus, marketDataConnectionEpoch, subscribeMarketData } = useRealtimeOptional();
  const [quotes, setQuotes] = useState<ReadonlyMap<string, RowQuote>>(() => new Map());
  const [quoteStatuses, setQuoteStatuses] = useState<ReadonlyMap<string, RowQuoteStatus>>(() => new Map());
  const [freshnessRevision, updateFreshnessClock] = useState(0);
  const pendingPersistenceRefreshRef = useRef(false);
  const [newName, setNewName] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [exchange, setExchange] = useState<WatchlistExchange>("NSE");
  const [symbol, setSymbol] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const selectedInstruments = useMemo(() => {
    const unique = new Map<string, InstrumentIdentity>();
    for (const instrument of state.selected?.instruments ?? []) {
      const identity = { exchange: instrument.exchange, symbol: instrument.symbol };
      unique.set(identityKey(identity), identity);
    }
    return [...unique.values()];
  }, [state.selected?.instruments]);
  const subscriptionKey = JSON.stringify([...selectedInstruments].sort((left, right) =>
    left.exchange.localeCompare(right.exchange) || left.symbol.localeCompare(right.symbol),
  ));
  const subscriptionTargetsKey = JSON.stringify([...selectedInstruments.slice(0, REALTIME_MAX_MARKET_DATA_SUBSCRIPTIONS_PER_SOCKET)].sort((left, right) =>
    left.exchange.localeCompare(right.exchange) || left.symbol.localeCompare(right.symbol),
  ));
  const activeInstrumentKeys = useMemo(
    () => new Set((JSON.parse(subscriptionKey) as InstrumentIdentity[]).map(identityKey)),
    [subscriptionKey],
  );

  useEffect(() => {
    void controller.load(null);
  }, [controller]);

  useEffect(() => {
    const instruments = JSON.parse(subscriptionKey) as InstrumentIdentity[];
    const subscriptionTargets = JSON.parse(subscriptionTargetsKey) as InstrumentIdentity[];
    const subscriptionTargetKeys = new Set(subscriptionTargets.map(identityKey));
    setQuotes((current) => {
      const next = new Map([...current].filter(([key]) => activeInstrumentKeys.has(key)));
      return next.size === current.size ? current : next;
    });
    setQuoteStatuses((current) => {
      const next = new Map<string, RowQuoteStatus>();
      instruments.forEach((instrument, index) => {
        const key = identityKey(instrument);
        next.set(key, !subscriptionTargetKeys.has(key)
          ? "subscription_limit"
          : current.get(key) ?? "loading");
      });
      return next;
    });

    const releases = subscriptionTargets.map((instrument) =>
      subscribeMarketData(instrument, (event, connectionEpoch) => {
        if (event.payload.instrument.exchange !== instrument.exchange || event.payload.instrument.symbol !== instrument.symbol) return;
        const key = identityKey(instrument);
        setQuotes((current) => {
          const previous = current.get(key);
          if (previous) {
            const previousAt = Date.parse(previous.event.payload.providerAt);
            const incomingAt = Date.parse(event.payload.providerAt);
            const previousReceivedAt = Date.parse(previous.event.payload.receivedAt);
            const incomingReceivedAt = Date.parse(event.payload.receivedAt);
            if (incomingAt < previousAt || (incomingAt === previousAt && incomingReceivedAt <= previousReceivedAt)) return current;
          }
          const next = new Map(current);
          next.set(key, {
            event,
            connectionEpoch: event.payload.deliveryKind === "update" ? connectionEpoch : null,
          });
          return next;
        });
        setQuoteStatuses((current) => {
          if (!current.has(key)) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }),
    );
    return () => releases.forEach((release) => release());
  }, [activeInstrumentKeys, subscriptionKey, subscriptionTargetsKey, subscribeMarketData]);

  useEffect(() => {
    const onSubscriptionState = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isRecord(detail) || !isRecord(detail.instrument)) return;
      const identity = normalizeWatchlistIdentity(detail.instrument);
      if (!identity) return;
      const key = identityKey(identity);
      if (!activeInstrumentKeys.has(key)) return;
      const code = typeof detail.code === "string" ? detail.code : "";
      const snapshotState = typeof detail.snapshotState === "string" ? detail.snapshotState : "";
      const nextStatus: RowQuoteStatus = code === "unsupported" || snapshotState === "unsupported"
        ? "unsupported"
        : code === "subscription_limit"
          ? "subscription_limit"
          : "unavailable";
      setQuoteStatuses((current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.set(key, nextStatus);
        return next;
      });
    };
    window.addEventListener("signalist:market-data-subscription", onSubscriptionState);
    return () => window.removeEventListener("signalist:market-data-subscription", onSubscriptionState);
  }, [activeInstrumentKeys]);

  useEffect(() => {
    const refreshFromPersistence = () => {
      const current = controller.getSnapshot();
      if (current.busy || current.status === "loading") {
        pendingPersistenceRefreshRef.current = true;
        return;
      }
      void controller.load(current.selectedId);
    };
    window.addEventListener("signalist:watchlists-updated", refreshFromPersistence);
    window.addEventListener("signalist:realtime-resync", refreshFromPersistence);
    return () => {
      window.removeEventListener("signalist:watchlists-updated", refreshFromPersistence);
      window.removeEventListener("signalist:realtime-resync", refreshFromPersistence);
    };
  }, [controller]);

  useEffect(() => {
    if (!pendingPersistenceRefreshRef.current || state.busy || state.status === "loading") return;
    pendingPersistenceRefreshRef.current = false;
    void controller.load(state.selectedId);
  }, [controller, state.busy, state.selectedId, state.status]);

  const nextFreshUntil = useMemo(() => {
    let earliest = Number.POSITIVE_INFINITY;
    for (const quote of quotes.values()) {
      const expiresAt = Date.parse(quote.event.payload.freshUntil);
      if (quote.event.payload.freshness === "fresh" && expiresAt > Date.now()) earliest = Math.min(earliest, expiresAt);
    }
    return Number.isFinite(earliest) ? earliest : null;
  }, [freshnessRevision, quotes]);

  useEffect(() => {
    if (nextFreshUntil === null) return;
    const timer = window.setTimeout(
      () => updateFreshnessClock((revision) => revision + 1),
      Math.max(0, nextFreshUntil - Date.now() + 1),
    );
    return () => window.clearTimeout(timer);
  }, [nextFreshUntil]);

  async function submitCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);
    await controller.create(newName);
    if (!controller.getSnapshot().error) setNewName("");
  }

  async function submitRename(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!editingId) return;
    setFormError(null);
    await controller.rename(editingId, renameValue);
    if (!controller.getSnapshot().error) setEditingId(null);
  }

  async function submitAddInstrument(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const identity = normalizeWatchlistIdentity({ exchange, symbol });
    if (!identity) {
      setFormError("Enter a valid NSE or BSE stock symbol.");
      return;
    }
    if (!state.selectedId) return;
    setFormError(null);
    await controller.addInstrument(state.selectedId, identity);
    if (!controller.getSnapshot().error) setSymbol("");
  }

  function beginRename(): void {
    if (!state.selected) return;
    setRenameValue(state.selected.name);
    setEditingId(state.selected.id);
    setFormError(null);
  }

  function confirmDelete(): void {
    if (state.selectedId && window.confirm("Delete this watchlist and all its saved instruments?")) {
      void controller.remove(state.selectedId);
      setEditingId(null);
    }
  }

  return (
    <section className="watchlists-page" aria-labelledby="watchlists-title">
      <header className="watchlists-heading">
        <div><p className="eyebrow">Your saved instruments</p><h1 id="watchlists-title">Watchlists</h1></div>
        <div className="watchlist-realtime-status" aria-live="polite">
          <span>Connection: {connectionLabel(realtimeStatus)}</span>
          <span>Market data: {marketDataLabel(marketDataStatus)}</span>
        </div>
      </header>

      {(state.error || formError) && <p className="watchlists-message watchlists-error" role="alert">{formError ?? state.error}</p>}
      {state.notice && <p className="watchlists-message watchlists-success" role="status">{state.notice}</p>}

      <div className="watchlists-layout">
        <aside className="watchlists-sidebar" aria-label="Your watchlists">
          <div className="watchlists-sidebar-heading"><h2>My lists</h2><span>{state.watchlists.length}</span></div>
          <form className="watchlist-create-form" onSubmit={(event) => void submitCreate(event)}>
            <label htmlFor="watchlist-new-name">Create a watchlist</label>
            <div className="watchlist-inline-field">
              <input
                id="watchlist-new-name"
                maxLength={64}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="e.g. Long-term ideas"
                disabled={state.busy}
                required
              />
              <button className="button button-primary" type="submit" disabled={state.busy || !newName.trim()}>
                {state.busy ? "Saving…" : "Create"}
              </button>
            </div>
          </form>

          {state.status === "loading" && <p className="watchlists-loading" role="status">Loading your watchlists…</p>}
          {state.status === "error" && <button className="button button-secondary" type="button" onClick={() => void controller.load()}>Retry</button>}
          {state.status === "loaded" && state.watchlists.length === 0 && (
            <p className="watchlists-empty">No watchlists yet. Create one to save NSE or BSE instruments.</p>
          )}
          {state.watchlists.length > 0 && <ul className="watchlist-list">
            {state.watchlists.map((watchlist, index) => <li key={watchlist.id}>
              <button
                className={`watchlist-select${state.selectedId === watchlist.id ? " watchlist-select-current" : ""}`}
                type="button"
                aria-pressed={state.selectedId === watchlist.id}
                onClick={() => void controller.select(watchlist.id)}
                disabled={state.busy}
              >
                <span>{watchlist.name}</span><small>{watchlist.instrumentCount} {watchlist.instrumentCount === 1 ? "instrument" : "instruments"}</small>
              </button>
              <div className="watchlist-order-actions" aria-label={`Reorder ${watchlist.name}`}>
                <button type="button" aria-label={`Move ${watchlist.name} up`} disabled={state.busy || index === 0} onClick={() => void controller.reorderWatchlists(watchlist.id, -1)}>↑</button>
                <button type="button" aria-label={`Move ${watchlist.name} down`} disabled={state.busy || index === state.watchlists.length - 1} onClick={() => void controller.reorderWatchlists(watchlist.id, 1)}>↓</button>
              </div>
            </li>)}
          </ul>}
        </aside>

        <section className="watchlist-detail-panel" aria-labelledby="watchlist-detail-title">
          {!state.selected && state.status === "loaded" && state.watchlists.length === 0 && (
            <div className="watchlist-detail-empty"><h2 id="watchlist-detail-title">Start a watchlist</h2><p>Your saved instruments will appear here in your chosen order.</p></div>
          )}
          {!state.selected && state.status === "loaded" && state.watchlists.length > 0 && (
            <p className="watchlists-loading" role="status">Loading selected watchlist…</p>
          )}
          {state.status === "loading" && !state.selected && <p className="watchlists-loading" role="status">Loading watchlist contents…</p>}
          {state.selected && <>
            <div className="watchlist-detail-heading">
              <div><p className="eyebrow">Selected watchlist</p><h2 id="watchlist-detail-title">{state.selected.name}</h2><p>{state.selected.instrumentCount} saved instruments</p></div>
              <div className="watchlist-actions">
                <button className="button button-secondary" type="button" onClick={beginRename} disabled={state.busy}>Rename</button>
                <button className="button button-danger" type="button" onClick={confirmDelete} disabled={state.busy}>Delete</button>
              </div>
            </div>

            {editingId === state.selected.id && <form className="watchlist-rename-form" onSubmit={(event) => void submitRename(event)}>
              <label htmlFor="watchlist-rename">New watchlist name</label>
              <div className="watchlist-inline-field">
                <input id="watchlist-rename" maxLength={64} value={renameValue} onChange={(event) => setRenameValue(event.target.value)} disabled={state.busy} required />
                <button className="button button-primary" type="submit" disabled={state.busy || !renameValue.trim()}>Save name</button>
                <button className="button button-secondary" type="button" onClick={() => setEditingId(null)} disabled={state.busy}>Cancel</button>
              </div>
            </form>}

            <form className="watchlist-add-form" onSubmit={(event) => void submitAddInstrument(event)}>
              <div className="watchlist-section-heading"><div><p className="eyebrow">Indian equities</p><h3>Add an instrument</h3></div></div>
              <div className="watchlist-add-fields">
                <div className="market-data-field">
                  <label htmlFor="watchlist-exchange">Exchange</label>
                  <select id="watchlist-exchange" value={exchange} onChange={(event) => setExchange(event.target.value as WatchlistExchange)} disabled={state.busy}>
                    {WATCHLIST_EXCHANGES.map((item) => <option key={item} value={item}>{item}</option>)}
                  </select>
                </div>
                <div className="market-data-field">
                  <label htmlFor="watchlist-symbol">Canonical symbol</label>
                  <input id="watchlist-symbol" value={symbol} maxLength={30} autoComplete="off" placeholder="e.g. RELIANCE" onChange={(event) => setSymbol(event.target.value.toUpperCase())} disabled={state.busy} required />
                </div>
                <button className="button button-primary" type="submit" disabled={state.busy || !symbol.trim()}>{state.busy ? "Saving…" : "Add instrument"}</button>
              </div>
            </form>

            {state.selected.instruments.length === 0
              ? <p className="watchlist-instruments-empty">This list is empty. Add an NSE or BSE symbol above to follow it here.</p>
              : <ul className="watchlist-instruments" aria-label={`${state.selected.name} instruments`}>
                {state.selected.instruments.map((instrument, index) => <InstrumentRow
                  key={instrument.id}
                  controller={controller}
                  watchlistId={state.selected!.id}
                  instrument={instrument}
                  quote={quotes.get(identityKey(instrument)) ?? null}
                  quoteStatus={quoteStatuses.get(identityKey(instrument)) ?? "loading"}
                  realtimeStatus={realtimeStatus}
                  marketDataStatus={marketDataStatus}
                  marketDataConnectionEpoch={marketDataConnectionEpoch}
                  freshnessRevision={freshnessRevision}
                  index={index}
                  count={state.selected!.instruments.length}
                  disabled={state.busy}
                />)}
              </ul>}
          </>}
          <p className="watchlist-disclaimer">Quotes are transient market-data observations, not persisted watchlist values. They never place orders or modify your paper-trading portfolio.</p>
        </section>
      </div>
    </section>
  );
}

const InstrumentRow = memo(function InstrumentRow({
  controller,
  watchlistId,
  instrument,
  quote,
  quoteStatus,
  realtimeStatus,
  marketDataStatus,
  marketDataConnectionEpoch,
  index,
  count,
  disabled,
}: Readonly<{
  controller: WatchlistsController;
  watchlistId: string;
  instrument: WatchlistInstrument;
  quote: RowQuote | null;
  quoteStatus: RowQuoteStatus;
  realtimeStatus: RealtimeConnectionStatus;
  marketDataStatus: MarketDataAvailabilityPayload | null;
  marketDataConnectionEpoch: number;
  freshnessRevision: number;
  index: number;
  count: number;
  disabled: boolean;
}>) {
  const onMove = useCallback((direction: -1 | 1) => {
    void controller.reorderInstruments(instrument.id, direction);
  }, [controller, instrument.id]);
  const onRemove = useCallback(() => {
    void controller.removeInstrument(watchlistId, instrument);
  }, [controller, instrument, watchlistId]);

  return <li className="watchlist-instrument-row">
    <div className="watchlist-instrument-identity"><span className="watchlist-exchange-pill">{instrument.exchange}</span><strong>{instrument.symbol}</strong></div>
    <WatchlistQuote
      instrument={instrument}
      quote={quote}
      quoteStatus={quoteStatus}
      realtimeStatus={realtimeStatus}
      marketDataStatus={marketDataStatus}
      marketDataConnectionEpoch={marketDataConnectionEpoch}
    />
    <div className="watchlist-instrument-actions">
      <button type="button" aria-label={`Move ${instrument.exchange} ${instrument.symbol} up`} disabled={disabled || index === 0} onClick={() => onMove(-1)}>↑</button>
      <button type="button" aria-label={`Move ${instrument.exchange} ${instrument.symbol} down`} disabled={disabled || index === count - 1} onClick={() => onMove(1)}>↓</button>
      <button className="watchlist-remove-button" type="button" onClick={onRemove} disabled={disabled}>Remove</button>
    </div>
  </li>;
});

function WatchlistQuote({
  instrument,
  quote,
  quoteStatus,
  realtimeStatus,
  marketDataStatus,
  marketDataConnectionEpoch,
}: Readonly<{
  instrument: WatchlistInstrument;
  quote: RowQuote | null;
  quoteStatus: RowQuoteStatus;
  realtimeStatus: RealtimeConnectionStatus;
  marketDataStatus: MarketDataAvailabilityPayload | null;
  marketDataConnectionEpoch: number;
}>) {
  if (quote) {
    const payload = quote.event.payload;
    const stale = payload.freshness === "stale" || Date.now() >= Date.parse(payload.freshUntil);
    const isLive = !stale && quote.connectionEpoch === marketDataConnectionEpoch &&
      payload.deliveryKind === "update" && payload.dataMode === "realtime" &&
      quoteStatus !== "unavailable" && quoteStatus !== "unsupported" && quoteStatus !== "subscription_limit" &&
      realtimeStatus === "connected" && marketDataStatus?.state === "connected";
    const label = stale
      ? "Stale"
      : isLive
        ? "Live"
        : payload.dataMode === "delayed"
          ? "Delayed"
          : payload.deliveryKind === "snapshot"
            ? "Fresh snapshot"
            : realtimeStatus === "reconnecting"
              ? "Reconnecting; last quote is not live"
              : realtimeStatus !== "connected"
                ? "Disconnected; last quote is not live"
                : marketDataStatus?.state !== "connected"
                  ? "Not live; last quote is fresh"
                  : "Fresh; not live";
    return <div className="watchlist-quote" aria-label={`${instrument.exchange} ${instrument.symbol} market data`}>
      <div className="watchlist-quote-price"><strong>{formatInrFromPaise(payload.pricePaise)}</strong><span className={stale ? "watchlist-quote-state watchlist-quote-stale" : "watchlist-quote-state"}>{label}</span></div>
      <small>Provider: {payload.providerId}</small>
      <small>Observed: {formatMarketTimestamp(payload.providerAt)}</small>
      <small>Received: {formatMarketTimestamp(payload.receivedAt)}</small>
    </div>;
  }

  let label: string;
  if (quoteStatus === "unsupported" || marketDataStatus?.reason === "provider_coverage_unverified") {
    label = "Unsupported / not verified: no confirmed streaming mapping";
  } else if (quoteStatus === "subscription_limit") {
    label = "Subscription limit reached";
  } else if (realtimeStatus === "reconnecting") {
    label = "Reconnecting; no valid quote available";
  } else if (realtimeStatus === "connecting") {
    label = "Connecting; quote snapshot pending";
  } else if (realtimeStatus !== "connected") {
    label = "Disconnected; no valid quote available";
  } else if (quoteStatus === "unavailable" || marketDataStatus?.state === "disabled" ||
      marketDataStatus?.state === "closed" || marketDataStatus?.state === "error") {
    label = "Unavailable: no valid quote available";
  } else {
    label = "Loading initial quote snapshot";
  }

  return <div className="watchlist-quote watchlist-quote-unavailable" role="status">{label}</div>;
}

function connectionLabel(status: RealtimeConnectionStatus): string {
  if (status === "connected") return "Connected";
  if (status === "connecting") return "Connecting";
  if (status === "reconnecting") return "Reconnecting";
  if (status === "authentication_rejected") return "Session rejected";
  if (status === "unavailable") return "Unavailable";
  return "Disconnected";
}

function marketDataLabel(status: MarketDataAvailabilityPayload | null): string {
  if (!status) return "Awaiting provider status";
  if (status.reason === "provider_coverage_unverified") return "Streaming coverage not verified";
  if (status.state === "connected") return "Stream connected";
  if (status.state === "connecting" || status.state === "reconnecting") return "Stream reconnecting";
  if (status.state === "disabled" || status.state === "closed") return "Unavailable";
  return "Stream unavailable";
}
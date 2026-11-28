import { useEffect, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import {
  normalizeWatchlistIdentity,
  WATCHLIST_EXCHANGES,
  watchlistApi,
  type WatchlistExchange,
  type WatchlistInstrument,
} from "./watchlists-api";
import { WatchlistsController } from "./watchlists-controller";

export function WatchlistsPage({ controller: providedController }: Readonly<{ controller?: WatchlistsController }> = {}) {
  const [controller] = useState(() => providedController ?? new WatchlistsController(watchlistApi));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [newName, setNewName] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [exchange, setExchange] = useState<WatchlistExchange>("NSE");
  const [symbol, setSymbol] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    void controller.load(null);
  }, [controller]);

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
        <p>Persisted across sessions. Prices and live updates are not shown here.</p>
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
              ? <p className="watchlist-instruments-empty">This list is empty. Add an NSE or BSE symbol above; no market prices are fetched or stored.</p>
              : <ul className="watchlist-instruments" aria-label={`${state.selected.name} instruments`}>
                {state.selected.instruments.map((instrument, index) => <InstrumentRow
                  key={instrument.id}
                  instrument={instrument}
                  index={index}
                  count={state.selected!.instruments.length}
                  disabled={state.busy}
                  onMove={(direction) => void controller.reorderInstruments(instrument.id, direction)}
                  onRemove={() => void controller.removeInstrument(state.selectedId!, instrument)}
                />)}
              </ul>}
          </>}
          <p className="watchlist-disclaimer">Saved symbols are canonical exchange identities only. Watchlists do not display prices or place orders.</p>
        </section>
      </div>
    </section>
  );
}

function InstrumentRow({
  instrument,
  index,
  count,
  disabled,
  onMove,
  onRemove,
}: Readonly<{
  instrument: WatchlistInstrument;
  index: number;
  count: number;
  disabled: boolean;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}>) {
  return <li className="watchlist-instrument-row">
    <div className="watchlist-instrument-identity"><span className="watchlist-exchange-pill">{instrument.exchange}</span><strong>{instrument.symbol}</strong></div>
    <div className="watchlist-instrument-actions">
      <button type="button" aria-label={`Move ${instrument.exchange} ${instrument.symbol} up`} disabled={disabled || index === 0} onClick={() => onMove(-1)}>↑</button>
      <button type="button" aria-label={`Move ${instrument.exchange} ${instrument.symbol} down`} disabled={disabled || index === count - 1} onClick={() => onMove(1)}>↓</button>
      <button className="watchlist-remove-button" type="button" onClick={onRemove} disabled={disabled}>Remove</button>
    </div>
  </li>;
}
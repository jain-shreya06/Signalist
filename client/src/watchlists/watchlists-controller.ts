import {
  WatchlistApiError,
  type WatchlistApi,
  type Watchlist,
  type WatchlistInstrumentIdentity,
  type WatchlistSummary,
} from "./watchlists-api";

export type WatchlistsState = Readonly<{
  status: "loading" | "loaded" | "error";
  watchlists: readonly WatchlistSummary[];
  selectedId: string | null;
  selected: Watchlist | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
}>;

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  unauthorized: "Your session has expired. Sign in again to manage watchlists.",
  invalid_name: "Enter a watchlist name with 1 to 64 characters.",
  duplicate_name: "A watchlist with that name already exists.",
  watchlist_limit_reached: "You have reached the maximum number of watchlists.",
  watchlist_not_found: "That watchlist is no longer available. Refresh and try again.",
  invalid_instrument: "Enter a supported NSE or BSE stock symbol.",
  duplicate_instrument: "That exchange and symbol are already in this watchlist.",
  instrument_limit_reached: "This watchlist has reached its instrument limit.",
  instrument_not_found: "That instrument is no longer in this watchlist.",
  invalid_order: "The order could not be saved because the list changed. Refresh and try again.",
  invalid_request: "The request could not be validated. Check the supplied fields.",
  concurrent_modification: "This watchlist changed elsewhere. Refresh and try again.",
  network_error: "The server could not be reached. Check your connection and retry.",
  invalid_response: "The server returned an invalid watchlist response.",
  unavailable: "Watchlists are temporarily unavailable. Please retry.",
};

export function watchlistErrorMessage(error: unknown): string {
  if (error instanceof WatchlistApiError) return ERROR_MESSAGES[error.code] ?? ERROR_MESSAGES.unavailable!;
  return ERROR_MESSAGES.unavailable!;
}

export class WatchlistsController {
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private state: WatchlistsState = {
    status: "loading",
    watchlists: [],
    selectedId: null,
    selected: null,
    busy: false,
    error: null,
    notice: null,
  };

  constructor(private readonly api: WatchlistApi) {}

  readonly getSnapshot = (): WatchlistsState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<WatchlistsState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  async load(preferredId: string | null = this.state.selectedId): Promise<void> {
    const requestGeneration = ++this.generation;
    this.update({ status: "loading", error: null });
    try {
      const watchlists = await this.api.list();
      if (requestGeneration !== this.generation) return;
      const selectedId = watchlists.some((item) => item.id === preferredId)
        ? preferredId
        : watchlists[0]?.id ?? null;
      const selected = selectedId ? await this.api.get(selectedId) : null;
      if (requestGeneration !== this.generation) return;
      this.update({ status: "loaded", watchlists, selectedId, selected, error: null });
    } catch (error) {
      if (requestGeneration !== this.generation) return;
      this.update({ status: "error", error: watchlistErrorMessage(error), selected: null });
    }
  }

  async select(watchlistId: string): Promise<void> {
    if (this.state.busy || !this.state.watchlists.some((item) => item.id === watchlistId)) return;
    const requestGeneration = ++this.generation;
    this.update({ selectedId: watchlistId, selected: null, error: null });
    try {
      const selected = await this.api.get(watchlistId);
      if (requestGeneration === this.generation) this.update({ selected });
    } catch (error) {
      if (requestGeneration === this.generation) this.update({ error: watchlistErrorMessage(error) });
    }
  }

  private async mutate(action: () => Promise<string | void>, preferredId: string | null, successMessage: string): Promise<void> {
    if (this.state.busy) return;
    this.update({ busy: true, error: null, notice: null });
    try {
      const actionResult = await action();
      await this.load(typeof actionResult === "string" ? actionResult : preferredId);
      if (this.state.status === "loaded") this.update({ notice: successMessage });
    } catch (error) {
      this.update({ error: watchlistErrorMessage(error) });
    } finally {
      this.update({ busy: false });
    }
  }

  create(name: string): Promise<void> {
    return this.mutate(async () => {
      const created = await this.api.create(name);
      return created.id;
    }, null, "Watchlist created.");
  }

  rename(watchlistId: string, name: string): Promise<void> {
    return this.mutate(async () => { await this.api.rename(watchlistId, name); }, watchlistId, "Watchlist renamed.");
  }

  remove(watchlistId: string): Promise<void> {
    return this.mutate(() => this.api.remove(watchlistId), null, "Watchlist deleted.");
  }

  addInstrument(watchlistId: string, instrument: WatchlistInstrumentIdentity): Promise<void> {
    return this.mutate(async () => { await this.api.addInstrument(watchlistId, instrument); }, watchlistId, "Instrument added.");
  }

  removeInstrument(watchlistId: string, instrument: WatchlistInstrumentIdentity): Promise<void> {
    return this.mutate(async () => { await this.api.removeInstrument(watchlistId, instrument); }, watchlistId, "Instrument removed.");
  }

  reorderWatchlists(watchlistId: string, direction: -1 | 1): Promise<void> {
    const index = this.state.watchlists.findIndex((item) => item.id === watchlistId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= this.state.watchlists.length) return Promise.resolve();
    const ids = this.state.watchlists.map((item) => item.id);
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    return this.mutate(async () => { await this.api.reorderWatchlists(ids); }, this.state.selectedId, "Watchlist order saved.");
  }

  reorderInstruments(instrumentId: string, direction: -1 | 1): Promise<void> {
    const instruments = this.state.selected?.instruments ?? [];
    const index = instruments.findIndex((item) => item.id === instrumentId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= instruments.length || !this.state.selectedId) return Promise.resolve();
    const ids = instruments.map((item) => item.id);
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    return this.mutate(
      async () => { await this.api.reorderInstruments(this.state.selectedId!, ids); },
      this.state.selectedId,
      "Instrument order saved.",
    );
  }
}
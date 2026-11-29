import {
  normalizeWatchlistInstrument,
  normalizeWatchlistName,
  WATCHLIST_LIMITS,
  type WatchlistErrorCode,
  type WatchlistInstrument,
  type WatchlistRecord,
  type WatchlistSnapshot,
  type WatchlistSummary,
} from "../domain/watchlists/watchlist.types.js";
import type { InstrumentIdentity } from "../domain/market-data/market-data.types.js";

export type WatchlistMutationKind =
  | "created"
  | "updated"
  | "deleted"
  | "duplicate_name"
  | "watchlist_limit_reached"
  | "watchlist_not_found"
  | "duplicate_instrument"
  | "instrument_limit_reached"
  | "instrument_not_found"
  | "invalid_order"
  | "concurrent_modification";

export interface WatchlistRepository {
  listForUser(userId: string): Promise<WatchlistSnapshot>;
  createForUser(userId: string, name: string, nameKey: string, now: Date): Promise<WatchlistMutationKind>;
  renameForUser(userId: string, watchlistId: string, name: string, nameKey: string, now: Date): Promise<WatchlistMutationKind>;
  deleteForUser(userId: string, watchlistId: string): Promise<WatchlistMutationKind>;
  addInstrumentForUser(
    userId: string,
    watchlistId: string,
    instrument: Readonly<{ exchange: "NSE" | "BSE"; symbol: string }>,
    now: Date,
  ): Promise<WatchlistMutationKind>;
  removeInstrumentForUser(
    userId: string,
    watchlistId: string,
    exchange: "NSE" | "BSE",
    symbol: string,
    now: Date,
  ): Promise<WatchlistMutationKind>;
  reorderWatchlistsForUser(
    userId: string,
    expectedRevision: number,
    watchlistIds: readonly string[],
  ): Promise<WatchlistMutationKind>;
  reorderInstrumentsForUser(
    userId: string,
    watchlistId: string,
    expectedRevision: number,
    instrumentIds: readonly string[],
  ): Promise<WatchlistMutationKind>;
}

export type WatchlistServiceResult<T> =
  | Readonly<{ success: true; value: T }>
  | Readonly<{ success: false; error: WatchlistErrorCode }>;

function isValidUserId(userId: unknown): userId is string {
  return typeof userId === "string" && userId.trim().length > 0 && userId.length <= WATCHLIST_LIMITS.maxUserIdLength;
}

function isWatchlistId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
}

function summarize(watchlist: WatchlistRecord): WatchlistSummary {
  return {
    id: watchlist.id,
    name: watchlist.name,
    instrumentCount: watchlist.instrumentCount,
    createdAt: watchlist.createdAt,
    updatedAt: watchlist.updatedAt,
  };
}

function errorForMutation(kind: WatchlistMutationKind): WatchlistErrorCode {
  switch (kind) {
    case "duplicate_name": return "duplicate_name";
    case "watchlist_limit_reached": return "watchlist_limit_reached";
    case "watchlist_not_found":
      return "watchlist_not_found";
    case "instrument_not_found": return "instrument_not_found";
    case "duplicate_instrument": return "duplicate_instrument";
    case "instrument_limit_reached": return "instrument_limit_reached";
    case "invalid_order": return "invalid_order";
    case "concurrent_modification": return "concurrent_modification";
    case "created":
    case "updated":
    case "deleted": return "unavailable";
  }
}

export function createWatchlistService(
  repository: WatchlistRepository,
  clock: () => Date = () => new Date(),
  onChanged: (userId: string) => void = () => undefined,
) {
  async function safely<T>(operation: () => Promise<T>): Promise<WatchlistServiceResult<T>> {
    try {
      return { success: true, value: await operation() };
    } catch {
      return { success: false, error: "unavailable" };
    }
  }

  async function list(userId: string): Promise<WatchlistServiceResult<readonly WatchlistSummary[]>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    return safely(async () => (await repository.listForUser(userId)).watchlists.map(summarize));
  }

  async function listInstrumentIdentities(userId: string): Promise<WatchlistServiceResult<readonly InstrumentIdentity[]>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    return safely(async () => {
      const snapshot = await repository.listForUser(userId);
      const identities = new Map<string, InstrumentIdentity>();
      for (const watchlist of snapshot.watchlists) {
        for (const instrument of watchlist.instruments) {
          identities.set(JSON.stringify([instrument.exchange, instrument.symbol]), {
            exchange: instrument.exchange,
            symbol: instrument.symbol,
          });
        }
      }
      return [...identities.values()];
    });
  }

  function notifyChanged(userId: string): void {
    try {
      onChanged(userId);
    } catch {
      // A realtime notification must not change the persisted mutation result.
    }
  }

  async function get(userId: string, watchlistId: string): Promise<WatchlistServiceResult<WatchlistRecord>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!isWatchlistId(watchlistId)) return { success: false, error: "watchlist_not_found" };
    const snapshotResult = await safely(() => repository.listForUser(userId));
    if (!snapshotResult.success) return snapshotResult;
    const watchlist = snapshotResult.value.watchlists.find((item) => item.id === watchlistId);
    return watchlist
      ? { success: true, value: watchlist }
      : { success: false, error: "watchlist_not_found" };
  }

  async function create(userId: string, rawName: unknown): Promise<WatchlistServiceResult<WatchlistRecord>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    const normalized = normalizeWatchlistName(rawName);
    if (!normalized.success) return { success: false, error: "invalid_name" };
    const mutation = await safely(() => repository.createForUser(userId, normalized.name, normalized.nameKey, clock()));
    if (!mutation.success) return mutation;
    if (mutation.value !== "created") return { success: false, error: errorForMutation(mutation.value) };
    notifyChanged(userId);
    const snapshot = await safely(() => repository.listForUser(userId));
    if (!snapshot.success) return snapshot;
    const created = snapshot.value.watchlists.find((item) => item.nameKey === normalized.nameKey);
    return created ? { success: true, value: created } : { success: false, error: "unavailable" };
  }

  async function rename(
    userId: string,
    watchlistId: string,
    rawName: unknown,
  ): Promise<WatchlistServiceResult<WatchlistRecord>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!isWatchlistId(watchlistId)) return { success: false, error: "watchlist_not_found" };
    const normalized = normalizeWatchlistName(rawName);
    if (!normalized.success) return { success: false, error: "invalid_name" };
    const currentSnapshot = await safely(() => repository.listForUser(userId));
    if (!currentSnapshot.success) return currentSnapshot;
    const current = currentSnapshot.value.watchlists.find((item) => item.id === watchlistId);
    if (!current) return { success: false, error: "watchlist_not_found" };
    if (current.name === normalized.name) return { success: true, value: current };
    const mutation = await safely(() => repository.renameForUser(
      userId, watchlistId, normalized.name, normalized.nameKey, clock(),
    ));
    if (!mutation.success) return mutation;
    if (mutation.value !== "updated") return { success: false, error: errorForMutation(mutation.value) };
    notifyChanged(userId);
    return get(userId, watchlistId);
  }

  async function remove(userId: string, watchlistId: string): Promise<WatchlistServiceResult<Readonly<{ deleted: true }>>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!isWatchlistId(watchlistId)) return { success: false, error: "watchlist_not_found" };
    const mutation = await safely(() => repository.deleteForUser(userId, watchlistId));
    if (!mutation.success) return mutation;
    if (mutation.value === "deleted") notifyChanged(userId);
    return mutation.value === "deleted"
      ? { success: true, value: { deleted: true } }
      : { success: false, error: errorForMutation(mutation.value) };
  }

  async function addInstrument(
    userId: string,
    watchlistId: string,
    rawInstrument: unknown,
  ): Promise<WatchlistServiceResult<WatchlistInstrument>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!isWatchlistId(watchlistId)) return { success: false, error: "watchlist_not_found" };
    const validated = normalizeWatchlistInstrument(rawInstrument);
    if (!validated.success) return { success: false, error: "invalid_instrument" };
    const mutation = await safely(() => repository.addInstrumentForUser(
      userId, watchlistId, validated.instrument, clock(),
    ));
    if (!mutation.success) return mutation;
    if (mutation.value !== "updated") return { success: false, error: errorForMutation(mutation.value) };
    notifyChanged(userId);
    const watchlist = await get(userId, watchlistId);
    if (!watchlist.success) return watchlist;
    const instrument = [...watchlist.value.instruments].reverse().find((item) =>
      item.exchange === validated.instrument.exchange && item.symbol === validated.instrument.symbol,
    );
    return instrument ? { success: true, value: instrument } : { success: false, error: "unavailable" };
  }

  async function removeInstrument(
    userId: string,
    watchlistId: string,
    rawInstrument: unknown,
  ): Promise<WatchlistServiceResult<Readonly<{ removed: true }>>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!isWatchlistId(watchlistId)) return { success: false, error: "watchlist_not_found" };
    const validated = normalizeWatchlistInstrument(rawInstrument);
    if (!validated.success) return { success: false, error: "invalid_instrument" };
    const mutation = await safely(() => repository.removeInstrumentForUser(
      userId, watchlistId, validated.instrument.exchange, validated.instrument.symbol, clock(),
    ));
    if (!mutation.success) return mutation;
    if (mutation.value === "updated") notifyChanged(userId);
    return mutation.value === "updated"
      ? { success: true, value: { removed: true } }
      : { success: false, error: errorForMutation(mutation.value) };
  }

  async function reorderWatchlists(
    userId: string,
    rawIds: unknown,
  ): Promise<WatchlistServiceResult<readonly WatchlistSummary[]>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!Array.isArray(rawIds) || rawIds.length > WATCHLIST_LIMITS.maxWatchlistsPerUser ||
      rawIds.some((id) => !isWatchlistId(id)) || new Set(rawIds).size !== rawIds.length) {
      return { success: false, error: "invalid_order" };
    }
    const snapshotResult = await safely(() => repository.listForUser(userId));
    if (!snapshotResult.success) return snapshotResult;
    const current = snapshotResult.value.watchlists;
    const ids = rawIds as string[];
    if (ids.length !== current.length || current.some((item) => !ids.includes(item.id))) {
      return { success: false, error: "invalid_order" };
    }
    if (ids.every((id, index) => id === current[index]?.id)) {
      return { success: true, value: current.map(summarize) };
    }
    const mutation = await safely(() => repository.reorderWatchlistsForUser(
      userId, snapshotResult.value.revision, ids,
    ));
    if (!mutation.success) return mutation;
    if (mutation.value !== "updated") return { success: false, error: errorForMutation(mutation.value) };
    notifyChanged(userId);
    return list(userId);
  }

  async function reorderInstruments(
    userId: string,
    watchlistId: string,
    rawIds: unknown,
  ): Promise<WatchlistServiceResult<WatchlistRecord>> {
    if (!isValidUserId(userId)) return { success: false, error: "unauthorized" };
    if (!isWatchlistId(watchlistId)) return { success: false, error: "watchlist_not_found" };
    if (!Array.isArray(rawIds) || rawIds.length > WATCHLIST_LIMITS.maxInstrumentsPerWatchlist ||
      rawIds.some((id) => !isWatchlistId(id)) || new Set(rawIds).size !== rawIds.length) {
      return { success: false, error: "invalid_order" };
    }
    const snapshotResult = await safely(() => repository.listForUser(userId));
    if (!snapshotResult.success) return snapshotResult;
    const watchlist = snapshotResult.value.watchlists.find((item) => item.id === watchlistId);
    if (!watchlist) return { success: false, error: "watchlist_not_found" };
    const ids = rawIds as string[];
    if (ids.length !== watchlist.instruments.length ||
      watchlist.instruments.some((item) => !ids.includes(item.id))) {
      return { success: false, error: "invalid_order" };
    }
    if (ids.every((id, index) => id === watchlist.instruments[index]?.id)) {
      return { success: true, value: watchlist };
    }
    const mutation = await safely(() => repository.reorderInstrumentsForUser(
      userId, watchlistId, snapshotResult.value.revision, ids,
    ));
    if (!mutation.success) return mutation;
    if (mutation.value !== "updated") return { success: false, error: errorForMutation(mutation.value) };
    notifyChanged(userId);
    return get(userId, watchlistId);
  }

  return Object.freeze({
    list,
    listInstrumentIdentities,
    get,
    create,
    rename,
    remove,
    addInstrument,
    removeInstrument,
    reorderWatchlists,
    reorderInstruments,
  });
}

export type WatchlistService = ReturnType<typeof createWatchlistService>;
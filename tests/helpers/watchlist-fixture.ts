import {
  WATCHLIST_LIMITS,
  type WatchlistInstrument,
  type WatchlistRecord,
  type WatchlistSnapshot,
} from "../../server/src/domain/watchlists/watchlist.types.ts";
import type { WatchlistMutationKind, WatchlistRepository } from "../../server/src/services/watchlist.service.ts";

function copyWatchlist(watchlist: WatchlistRecord): WatchlistRecord {
  return {
    ...watchlist,
    createdAt: new Date(watchlist.createdAt),
    updatedAt: new Date(watchlist.updatedAt),
    instruments: watchlist.instruments.map((instrument) => ({ ...instrument, addedAt: new Date(instrument.addedAt) })),
  };
}

function copySnapshot(snapshot: WatchlistSnapshot): WatchlistSnapshot {
  return { revision: snapshot.revision, watchlists: snapshot.watchlists.map(copyWatchlist) };
}

export function createWatchlistFixture() {
  const records = new Map<string, WatchlistSnapshot>();
  let nextId = 1;
  let shouldFail = false;

  function id(): string {
    return (nextId++).toString(16).padStart(24, "0");
  }

  function current(userId: string): WatchlistSnapshot {
    let snapshot = records.get(userId);
    if (!snapshot) {
      snapshot = { revision: 0, watchlists: [] };
      records.set(userId, snapshot);
    }
    return snapshot;
  }

  const repository: WatchlistRepository = {
    async listForUser(userId) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      return copySnapshot(records.get(userId) ?? { revision: 0, watchlists: [] });
    },
    async createForUser(userId, name, nameKey, now) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      if (snapshot.watchlists.some((item) => item.nameKey === nameKey)) return "duplicate_name";
      if (snapshot.watchlists.length >= WATCHLIST_LIMITS.maxWatchlistsPerUser) return "watchlist_limit_reached";
      const created: WatchlistRecord = {
        id: id(), name, nameKey, instrumentCount: 0, instruments: [],
        createdAt: new Date(now), updatedAt: new Date(now),
      };
      records.set(userId, { revision: snapshot.revision + 1, watchlists: [...snapshot.watchlists, created] });
      return "created";
    },
    async renameForUser(userId, watchlistId, name, nameKey, now) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      const index = snapshot.watchlists.findIndex((item) => item.id === watchlistId);
      if (index < 0) return "watchlist_not_found";
      if (snapshot.watchlists.some((item) => item.id !== watchlistId && item.nameKey === nameKey)) return "duplicate_name";
      const watchlists = [...snapshot.watchlists];
      watchlists[index] = { ...watchlists[index]!, name, nameKey, updatedAt: new Date(now) };
      records.set(userId, { revision: snapshot.revision + 1, watchlists });
      return "updated";
    },
    async deleteForUser(userId, watchlistId) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      const watchlists = snapshot.watchlists.filter((item) => item.id !== watchlistId);
      if (watchlists.length === snapshot.watchlists.length) return "watchlist_not_found";
      records.set(userId, { revision: snapshot.revision + 1, watchlists });
      return "deleted";
    },
    async addInstrumentForUser(userId, watchlistId, identity, now) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      const index = snapshot.watchlists.findIndex((item) => item.id === watchlistId);
      if (index < 0) return "watchlist_not_found";
      const watchlist = snapshot.watchlists[index]!;
      if (watchlist.instruments.some((item) => item.exchange === identity.exchange && item.symbol === identity.symbol)) {
        return "duplicate_instrument";
      }
      if (watchlist.instruments.length >= WATCHLIST_LIMITS.maxInstrumentsPerWatchlist) return "instrument_limit_reached";
      const instrument: WatchlistInstrument = { ...identity, id: id(), addedAt: new Date(now) };
      const watchlists = [...snapshot.watchlists];
      watchlists[index] = {
        ...watchlist,
        instruments: [...watchlist.instruments, instrument],
        instrumentCount: watchlist.instrumentCount + 1,
        updatedAt: new Date(now),
      };
      records.set(userId, { revision: snapshot.revision + 1, watchlists });
      return "updated";
    },
    async removeInstrumentForUser(userId, watchlistId, exchange, symbol, now) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      const index = snapshot.watchlists.findIndex((item) => item.id === watchlistId);
      if (index < 0) return "watchlist_not_found";
      const watchlist = snapshot.watchlists[index]!;
      const instruments = watchlist.instruments.filter((item) => item.exchange !== exchange || item.symbol !== symbol);
      if (instruments.length === watchlist.instruments.length) return "instrument_not_found";
      const watchlists = [...snapshot.watchlists];
      watchlists[index] = { ...watchlist, instruments, instrumentCount: instruments.length, updatedAt: new Date(now) };
      records.set(userId, { revision: snapshot.revision + 1, watchlists });
      return "updated";
    },
    async reorderWatchlistsForUser(userId, expectedRevision, watchlistIds): Promise<WatchlistMutationKind> {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      if (snapshot.revision !== expectedRevision) return "concurrent_modification";
      const byId = new Map(snapshot.watchlists.map((item) => [item.id, item]));
      if (watchlistIds.length !== byId.size || watchlistIds.some((item) => !byId.has(item))) return "invalid_order";
      records.set(userId, { revision: snapshot.revision + 1, watchlists: watchlistIds.map((item) => byId.get(item)!) });
      return "updated";
    },
    async reorderInstrumentsForUser(userId, watchlistId, expectedRevision, instrumentIds) {
      if (shouldFail) throw new Error("private persistence diagnostic");
      const snapshot = current(userId);
      if (snapshot.revision !== expectedRevision) return "concurrent_modification";
      const index = snapshot.watchlists.findIndex((item) => item.id === watchlistId);
      if (index < 0) return "watchlist_not_found";
      const watchlist = snapshot.watchlists[index]!;
      const byId = new Map(watchlist.instruments.map((item) => [item.id, item]));
      if (instrumentIds.length !== byId.size || instrumentIds.some((item) => !byId.has(item))) return "invalid_order";
      const watchlists = [...snapshot.watchlists];
      watchlists[index] = { ...watchlist, instruments: instrumentIds.map((item) => byId.get(item)!) };
      records.set(userId, { revision: snapshot.revision + 1, watchlists });
      return "updated";
    },
  };

  return {
    repository,
    records,
    failPersistence() { shouldFail = true; },
    restorePersistence() { shouldFail = false; },
    seed(userId: string, snapshot: WatchlistSnapshot) { records.set(userId, copySnapshot(snapshot)); },
  };
}
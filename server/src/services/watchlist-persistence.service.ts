import { Types } from "mongoose";
import {
  WATCHLIST_LIMITS,
  type WatchlistInstrument,
  type WatchlistRecord,
  type WatchlistSnapshot,
} from "../domain/watchlists/watchlist.types.js";
import {
  WatchlistCollection,
  type WatchlistCollectionDocument,
} from "../models/watchlist-collection.model.js";
import type {
  WatchlistMutationKind,
  WatchlistRepository,
} from "./watchlist.service.js";

type WatchlistRoot = Readonly<{
  revision: number;
  watchlistCount: number;
  watchlists: readonly Readonly<Record<string, unknown>>[];
}>;

function asRoot(document: WatchlistCollectionDocument): WatchlistRoot {
  return document.toObject({ depopulate: true, versionKey: false }) as unknown as WatchlistRoot;
}

function asInstrument(value: Readonly<Record<string, unknown>>): WatchlistInstrument {
  return {
    id: String(value._id),
    exchange: value.exchange as "NSE" | "BSE",
    symbol: String(value.symbol),
    addedAt: new Date(value.addedAt as Date),
  };
}

function asWatchlist(value: Readonly<Record<string, unknown>>): WatchlistRecord {
  const instruments = (Array.isArray(value.instruments) ? value.instruments : [])
    .map((item) => asInstrument(item as Readonly<Record<string, unknown>>));
  return {
    id: String(value._id),
    name: String(value.name),
    nameKey: String(value.nameKey),
    instrumentCount: Number(value.instrumentCount),
    instruments,
    createdAt: new Date(value.createdAt as Date),
    updatedAt: new Date(value.updatedAt as Date),
  };
}

function snapshotFrom(document: WatchlistCollectionDocument | null): WatchlistSnapshot {
  if (!document) return { revision: 0, watchlists: [] };
  const root = asRoot(document);
  return {
    revision: root.revision,
    watchlists: root.watchlists.map(asWatchlist),
  };
}

function objectId(id: string): Types.ObjectId | null {
  return /^[a-f\d]{24}$/i.test(id) ? new Types.ObjectId(id) : null;
}

function duplicateOrMissingWatchlist(
  snapshot: WatchlistSnapshot,
  watchlistId: string,
): WatchlistMutationKind {
  return snapshot.watchlists.some((watchlist) => watchlist.id === watchlistId)
    ? "instrument_not_found"
    : "watchlist_not_found";
}

export function createMongooseWatchlistRepository(
  collection: typeof WatchlistCollection = WatchlistCollection,
  ensureIndexes: () => Promise<unknown> = () => collection.createIndexes(),
): WatchlistRepository {
  let indexesReady: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    indexesReady ??= ensureIndexes().then(() => undefined).catch((error: unknown) => {
      indexesReady = null;
      throw error;
    });
    await indexesReady;
  }

  async function ensureRoot(userId: string): Promise<void> {
    await prepare();
    try {
      await collection.findOneAndUpdate(
        { userId },
        { $setOnInsert: { userId } },
        { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true },
      ).exec();
    } catch (error) {
      if ((error as { code?: unknown }).code !== 11000) throw error;
      const existing = await collection.findOne({ userId }).exec();
      if (!existing) throw error;
    }
  }

  async function readForUser(userId: string): Promise<WatchlistCollectionDocument | null> {
    await prepare();
    return collection.findOne({ userId }).exec();
  }

  async function inspectMutationFailure(userId: string): Promise<WatchlistSnapshot> {
    return snapshotFrom(await readForUser(userId));
  }

  return {
    async listForUser(userId) {
      return snapshotFrom(await readForUser(userId));
    },

    async createForUser(userId, name, nameKey, now) {
      await ensureRoot(userId);
      const update = await collection.updateOne(
        {
          userId,
          watchlistCount: { $lt: WATCHLIST_LIMITS.maxWatchlistsPerUser },
          watchlists: { $not: { $elemMatch: { nameKey } } },
        },
        {
          $push: {
            watchlists: {
              name,
              nameKey,
              instrumentCount: 0,
              instruments: [],
              createdAt: now,
              updatedAt: now,
            },
          },
          $inc: { watchlistCount: 1, revision: 1 },
        },
        { runValidators: true },
      ).exec();
      if (update.modifiedCount === 1) return "created";
      const current = await inspectMutationFailure(userId);
      if (current.watchlists.some((watchlist) => watchlist.nameKey === nameKey)) return "duplicate_name";
      return current.watchlists.length >= WATCHLIST_LIMITS.maxWatchlistsPerUser
        ? "watchlist_limit_reached"
        : "concurrent_modification";
    },

    async renameForUser(userId, watchlistId, name, nameKey, now) {
      const id = objectId(watchlistId);
      if (!id) return "watchlist_not_found";
      await prepare();
      const update = await collection.updateOne(
        {
          userId,
          watchlists: { $elemMatch: { _id: id } },
          $and: [{
            watchlists: { $not: { $elemMatch: { _id: { $ne: id }, nameKey } } },
          }],
        },
        {
          $set: {
            "watchlists.$[list].name": name,
            "watchlists.$[list].nameKey": nameKey,
            "watchlists.$[list].updatedAt": now,
          },
          $inc: { revision: 1 },
        },
        { arrayFilters: [{ "list._id": id }], runValidators: true },
      ).exec();
      if (update.modifiedCount === 1) return "updated";
      const current = await inspectMutationFailure(userId);
      if (!current.watchlists.some((watchlist) => watchlist.id === watchlistId)) return "watchlist_not_found";
      return current.watchlists.some((watchlist) => watchlist.id !== watchlistId && watchlist.nameKey === nameKey)
        ? "duplicate_name"
        : "concurrent_modification";
    },

    async deleteForUser(userId, watchlistId) {
      const id = objectId(watchlistId);
      if (!id) return "watchlist_not_found";
      await prepare();
      const update = await collection.updateOne(
        { userId, watchlists: { $elemMatch: { _id: id } } },
        { $pull: { watchlists: { _id: id } }, $inc: { watchlistCount: -1, revision: 1 } },
      ).exec();
      return update.modifiedCount === 1 ? "deleted" : "watchlist_not_found";
    },

    async addInstrumentForUser(userId, watchlistId, instrument, now) {
      const id = objectId(watchlistId);
      if (!id) return "watchlist_not_found";
      await prepare();
      const update = await collection.updateOne(
        {
          userId,
          watchlists: {
            $elemMatch: {
              _id: id,
              instrumentCount: { $lt: WATCHLIST_LIMITS.maxInstrumentsPerWatchlist },
              instruments: { $not: { $elemMatch: { ...instrument } } },
            },
          },
        },
        {
          $push: {
            "watchlists.$[list].instruments": {
              ...instrument,
              addedAt: now,
            },
          },
          $inc: { "watchlists.$[list].instrumentCount": 1, revision: 1 },
          $set: { "watchlists.$[list].updatedAt": now },
        },
        { arrayFilters: [{ "list._id": id }], runValidators: true },
      ).exec();
      if (update.modifiedCount === 1) return "updated";
      const current = await inspectMutationFailure(userId);
      const watchlist = current.watchlists.find((item) => item.id === watchlistId);
      if (!watchlist) return "watchlist_not_found";
      if (watchlist.instruments.some((item) => item.exchange === instrument.exchange && item.symbol === instrument.symbol)) {
        return "duplicate_instrument";
      }
      return watchlist.instruments.length >= WATCHLIST_LIMITS.maxInstrumentsPerWatchlist
        ? "instrument_limit_reached"
        : "concurrent_modification";
    },

    async removeInstrumentForUser(userId, watchlistId, exchange, symbol, now) {
      const id = objectId(watchlistId);
      if (!id) return "watchlist_not_found";
      await prepare();
      const update = await collection.updateOne(
        {
          userId,
          watchlists: {
            $elemMatch: {
              _id: id,
              instruments: { $elemMatch: { exchange, symbol } },
            },
          },
        },
        {
          $pull: { "watchlists.$[list].instruments": { exchange, symbol } },
          $inc: { "watchlists.$[list].instrumentCount": -1, revision: 1 },
          $set: { "watchlists.$[list].updatedAt": now },
        },
        { arrayFilters: [{ "list._id": id }], runValidators: true },
      ).exec();
      if (update.modifiedCount === 1) return "updated";
      return duplicateOrMissingWatchlist(await inspectMutationFailure(userId), watchlistId);
    },

    async reorderWatchlistsForUser(userId, expectedRevision, watchlistIds) {
      await prepare();
      const current = await collection.findOne({ userId, revision: expectedRevision }).exec();
      if (!current) return "concurrent_modification";
      const byId = new Map(current.watchlists.map((item) => [item._id.toString(), item]));
      if (watchlistIds.length !== byId.size || watchlistIds.some((id) => !byId.has(id))) return "invalid_order";
      const ordered = watchlistIds.map((id) => byId.get(id)!);
      const update = await collection.updateOne(
        { userId, revision: expectedRevision },
        { $set: { watchlists: ordered }, $inc: { revision: 1 } },
        { runValidators: true },
      ).exec();
      return update.modifiedCount === 1 ? "updated" : "concurrent_modification";
    },

    async reorderInstrumentsForUser(userId, watchlistId, expectedRevision, instrumentIds) {
      const id = objectId(watchlistId);
      if (!id) return "watchlist_not_found";
      await prepare();
      const current = await collection.findOne({ userId, revision: expectedRevision }).exec();
      if (!current) return "concurrent_modification";
      const watchlist = current.watchlists.find((item) => item._id.toString() === watchlistId);
      if (!watchlist) return "watchlist_not_found";
      const byId = new Map(watchlist.instruments.map((item) => [item._id.toString(), item]));
      if (instrumentIds.length !== byId.size || instrumentIds.some((itemId) => !byId.has(itemId))) return "invalid_order";
      const ordered = instrumentIds.map((itemId) => byId.get(itemId)!);
      const update = await collection.updateOne(
        { userId, revision: expectedRevision, watchlists: { $elemMatch: { _id: id } } },
        {
          $set: { "watchlists.$[list].instruments": ordered, "watchlists.$[list].updatedAt": new Date() },
          $inc: { revision: 1 },
        },
        { arrayFilters: [{ "list._id": id }], runValidators: true },
      ).exec();
      return update.modifiedCount === 1 ? "updated" : "concurrent_modification";
    },
  };
}

export const watchlistRepository = createMongooseWatchlistRepository();
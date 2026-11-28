import assert from "node:assert/strict";
import test from "node:test";
import { Types } from "mongoose";
import { WATCHLIST_LIMITS } from "../server/src/domain/watchlists/watchlist.types.ts";
import { WatchlistCollection } from "../server/src/models/watchlist-collection.model.ts";
import { createMongooseWatchlistRepository } from "../server/src/services/watchlist-persistence.service.ts";

type RecordedCall = Readonly<{ method: string; filter: Record<string, unknown>; update?: Record<string, unknown>; options?: Record<string, unknown> }>;

function createMockCollection() {
  const calls: RecordedCall[] = [];
  let indexes = 0;
  let root: unknown = null;
  const query = <T>(value: T) => ({ exec: async () => value });
  const collection = {
    createIndexes: async () => { indexes += 1; return []; },
    findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, options: Record<string, unknown>) {
      calls.push({ method: "findOneAndUpdate", filter, update, options });
      return query(root);
    },
    findOne(filter: Record<string, unknown>) {
      calls.push({ method: "findOne", filter });
      return query(root);
    },
    updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, options?: Record<string, unknown>) {
      calls.push({ method: "updateOne", filter, update, options });
      return query({ modifiedCount: 1 });
    },
    setRoot(value: unknown) { root = value; },
  };
  return { collection, calls, indexCount: () => indexes };
}

test("Mongoose persistence uses owner-scoped atomic name, watchlist-limit and instrument-duplicate guards", async () => {
  const mock = createMockCollection();
  const repository = createMongooseWatchlistRepository(
    mock.collection as unknown as typeof WatchlistCollection,
    () => mock.collection.createIndexes(),
  );
  const now = new Date("2026-03-01T10:00:00.000Z");
  assert.equal(await repository.createForUser("user-a", "Research", "research", now), "created");
  assert.equal(await repository.addInstrumentForUser(
    "user-a", "000000000000000000000001", { exchange: "NSE", symbol: "RELIANCE" }, now,
  ), "updated");

  const createFilter = mock.calls.find((call) => call.method === "updateOne")?.filter;
  assert.equal(createFilter?.userId, "user-a");
  assert.deepEqual(createFilter?.watchlistCount, { $lt: WATCHLIST_LIMITS.maxWatchlistsPerUser });
  assert.deepEqual(createFilter?.watchlists, { $not: { $elemMatch: { nameKey: "research" } } });
  const createUpdate = mock.calls.find((call) => call.method === "updateOne")?.update;
  assert.deepEqual(createUpdate?.$inc, { watchlistCount: 1, revision: 1 });
  assert.equal(mock.indexCount(), 1);

  const addCall = mock.calls.filter((call) => call.method === "updateOne")[1]!;
  assert.equal(addCall.filter.userId, "user-a");
  const listGuard = (addCall.filter.watchlists as { $elemMatch: Record<string, unknown> }).$elemMatch;
  assert.equal((listGuard._id as Types.ObjectId).toString(), "000000000000000000000001");
  assert.deepEqual(listGuard.instrumentCount, { $lt: WATCHLIST_LIMITS.maxInstrumentsPerWatchlist });
  assert.deepEqual(listGuard.instruments, { $not: { $elemMatch: { exchange: "NSE", symbol: "RELIANCE" } } });
  assert.deepEqual(addCall.options?.arrayFilters, [{ "list._id": new Types.ObjectId("000000000000000000000001") }]);
  assert.deepEqual((addCall.update?.$inc as Record<string, unknown>)["watchlists.$[list].instrumentCount"], 1);
});

test("duplicate owner upsert recovery reads through the injected collection", async () => {
  const mock = createMockCollection();
  let injectedReads = 0;
  let globalReads = 0;
  const injectedCollection = {
    ...mock.collection,
    findOneAndUpdate() {
      return { exec: async () => { throw Object.assign(new Error("duplicate key"), { code: 11000 }); } };
    },
    findOne(filter: Record<string, unknown>) {
      injectedReads += 1;
      return { exec: async () => { mock.collection.findOne(filter); return {}; } };
    },
  };
  const originalFindOne = WatchlistCollection.findOne;
  WatchlistCollection.findOne = (() => {
    globalReads += 1;
    return { exec: async () => null };
  }) as typeof WatchlistCollection.findOne;

  try {
    const repository = createMongooseWatchlistRepository(
      injectedCollection as unknown as typeof WatchlistCollection,
      () => mock.collection.createIndexes(),
    );
    assert.equal(await repository.createForUser("user-a", "Research", "research", new Date()), "created");
    assert.equal(injectedReads, 1);
    assert.equal(globalReads, 0);
  } finally {
    WatchlistCollection.findOne = originalFindOne;
  }
});

test("Mongoose rename and delete filters include both owner and embedded watchlist identity", async () => {
  const mock = createMockCollection();
  const repository = createMongooseWatchlistRepository(
    mock.collection as unknown as typeof WatchlistCollection,
    () => mock.collection.createIndexes(),
  );
  const watchlistId = "000000000000000000000001";
  const now = new Date("2026-03-01T10:00:00.000Z");
  assert.equal(await repository.renameForUser("user-a", watchlistId, "New name", "new name", now), "updated");
  assert.equal(await repository.deleteForUser("user-a", watchlistId), "deleted");

  const [rename, deletion] = mock.calls.filter((call) => call.method === "updateOne");
  assert.equal(rename?.filter.userId, "user-a");
  const renameWatchlist = (rename?.filter.watchlists as { $elemMatch: Record<string, unknown> }).$elemMatch;
  assert.equal((renameWatchlist._id as Types.ObjectId).toString(), watchlistId);
  const duplicateNameGuard = ((rename?.filter.$and as Array<Record<string, unknown>>)[0]?.watchlists as {
    $not: { $elemMatch: { _id: { $ne: Types.ObjectId }; nameKey: string } };
  }).$not.$elemMatch;
  assert.equal(duplicateNameGuard._id.$ne.toString(), watchlistId);
  assert.equal(duplicateNameGuard.nameKey, "new name");
  assert.equal(deletion?.filter.userId, "user-a");
  const deleteWatchlist = (deletion?.filter.watchlists as { $elemMatch: Record<string, unknown> }).$elemMatch;
  assert.equal((deleteWatchlist._id as Types.ObjectId).toString(), watchlistId);
  assert.deepEqual(deletion?.update?.$pull, { watchlists: { _id: new Types.ObjectId(watchlistId) } });
});

test("Mongoose persistence scopes instrument removal and reorder compare-and-set by owner and revision", async () => {
  const mock = createMockCollection();
  const listId = new Types.ObjectId("000000000000000000000001");
  const instrumentId = new Types.ObjectId("000000000000000000000002");
  mock.collection.setRoot({
    revision: 7,
    watchlists: [{
      _id: listId,
      instruments: [{ _id: instrumentId }],
    }],
  });
  const repository = createMongooseWatchlistRepository(
    mock.collection as unknown as typeof WatchlistCollection,
    () => mock.collection.createIndexes(),
  );
  const now = new Date("2026-03-01T10:00:00.000Z");
  assert.equal(await repository.removeInstrumentForUser("user-a", listId.toString(), "BSE", "500325", now), "updated");
  assert.equal(await repository.reorderWatchlistsForUser("user-a", 7, [listId.toString()]), "updated");
  assert.equal(await repository.reorderInstrumentsForUser("user-a", listId.toString(), 7, [instrumentId.toString()]), "updated");

  const writes = mock.calls.filter((call) => call.method === "updateOne");
  for (const write of writes) assert.equal(write.filter.userId, "user-a");
  const removal = writes[0]!;
  const removalList = (removal.filter.watchlists as { $elemMatch: Record<string, unknown> }).$elemMatch;
  assert.deepEqual(removalList.instruments, { $elemMatch: { exchange: "BSE", symbol: "500325" } });
  assert.deepEqual(removal.update?.$pull, { "watchlists.$[list].instruments": { exchange: "BSE", symbol: "500325" } });

  const watchlistReorder = writes[1]!;
  assert.equal(watchlistReorder.filter.revision, 7);
  assert.equal((watchlistReorder.update?.$inc as Record<string, unknown>).revision, 1);
  const instrumentReorder = writes[2]!;
  assert.equal(instrumentReorder.filter.revision, 7);
  assert.deepEqual(instrumentReorder.options?.arrayFilters, [{ "list._id": listId }]);
  assert.equal(mock.calls.filter((call) => call.method === "findOne").length, 2);
});
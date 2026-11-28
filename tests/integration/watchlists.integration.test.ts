import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mongoose from "mongoose";
import { ensureWatchlistCollectionIndexes, WatchlistCollection } from "../../server/src/models/watchlist-collection.model.ts";
import { createMongooseWatchlistRepository } from "../../server/src/services/watchlist-persistence.service.ts";
import {
  connectToTestDatabase,
  disconnectFromTestDatabase,
  TEST_DATABASE_NAME,
} from "../../server/src/test-database.ts";

function isDuplicateKeyError(error: unknown): error is { code: number } {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

test("Task 5 watchlist persistence behaves correctly in MongoDB", async (context) => {
  const runId = randomUUID();
  const ownerIds = [
    `task-5-watchlists-${runId}-primary`,
    `task-5-watchlists-${runId}-secondary`,
    `task-5-watchlists-${runId}-duplicate-recovery`,
  ];
  const [primaryOwner, secondaryOwner, recoveryOwner] = ownerIds;
  const ownsTestConnection = mongoose.connection.readyState === 0;
  let database: Awaited<ReturnType<typeof connectToTestDatabase>> | undefined;
  let cleanupAuthorized = false;
  let testFailure: unknown;
  let hasTestFailure = false;

  try {
    assert.equal(ownsTestConnection, true, "The test requires an unused default Mongoose connection.");
    assert.equal(process.env.SIGNALIST_INTEGRATION_TESTS, "true", "The guarded integration runner must start this test.");
    database = await connectToTestDatabase();
    assert.equal(database.connection.name, TEST_DATABASE_NAME);

    const preexistingOwners = await WatchlistCollection.find({ userId: { $in: ownerIds } })
      .select({ userId: 1 })
      .lean()
      .exec();
    assert.deepEqual(preexistingOwners, [], "The unique run namespace must be unused before creating test data.");
    cleanupAuthorized = true;

    await ensureWatchlistCollectionIndexes();
    const repository = createMongooseWatchlistRepository();
    const now = new Date("2026-03-01T10:00:00.000Z");

    await context.test("creates the required owner index without dropping existing indexes", async () => {
      const indexes = await WatchlistCollection.collection.listIndexes().toArray();
      const ownerIndex = indexes.find((index) => index.name === "uniq_watchlist_collections_userId");
      assert.ok(ownerIndex);
      assert.equal(ownerIndex.unique, true);
      assert.deepEqual(ownerIndex.key, { userId: 1 });
    });

    await context.test("persists CRUD, exchange identity, ordering, and owner isolation", async () => {
      assert.equal(await repository.createForUser(primaryOwner!, "Research", "research", now), "created");
      assert.equal(await repository.createForUser(primaryOwner!, "Long term", "long term", now), "created");
      assert.equal(await repository.createForUser(secondaryOwner!, "Private", "private", now), "created");

      const createdSnapshot = await repository.listForUser(primaryOwner!);
      assert.equal(createdSnapshot.watchlists.length, 2);
      assert.deepEqual(createdSnapshot.watchlists.map((item) => item.name), ["Research", "Long term"]);
      const primary = createdSnapshot.watchlists[0]!;
      const secondary = createdSnapshot.watchlists[1]!;
      assert.ok(primary.createdAt instanceof Date);
      assert.ok(primary.updatedAt instanceof Date);

      assert.equal(
        await repository.renameForUser(primaryOwner!, primary.id, "Renamed research", "renamed research", now),
        "updated",
      );
      assert.equal((await repository.listForUser(primaryOwner!)).watchlists[0]?.name, "Renamed research");

      assert.equal(
        await repository.addInstrumentForUser(primaryOwner!, primary.id, { exchange: "NSE", symbol: "INFY" }, now),
        "updated",
      );
      assert.equal(
        await repository.addInstrumentForUser(primaryOwner!, primary.id, { exchange: "NSE", symbol: "TCS" }, now),
        "updated",
      );
      assert.equal(
        await repository.addInstrumentForUser(primaryOwner!, primary.id, { exchange: "BSE", symbol: "INFY" }, now),
        "updated",
      );
      assert.equal(
        await repository.addInstrumentForUser(primaryOwner!, primary.id, { exchange: "NSE", symbol: "INFY" }, now),
        "duplicate_instrument",
      );

      const beforeInstrumentReorder = await repository.listForUser(primaryOwner!);
      const instrumentIds = beforeInstrumentReorder.watchlists[0]!.instruments.map((item) => item.id);
      assert.deepEqual(
        beforeInstrumentReorder.watchlists[0]!.instruments.map((item) => `${item.exchange}:${item.symbol}`),
        ["NSE:INFY", "NSE:TCS", "BSE:INFY"],
      );
      assert.equal(
        await repository.reorderInstrumentsForUser(
          primaryOwner!,
          primary.id,
          beforeInstrumentReorder.revision,
          [instrumentIds[2]!, instrumentIds[1]!, instrumentIds[0]!],
        ),
        "updated",
      );
      assert.equal(
        await repository.reorderInstrumentsForUser(
          primaryOwner!,
          primary.id,
          beforeInstrumentReorder.revision,
          instrumentIds,
        ),
        "concurrent_modification",
      );

      const beforeConflictingReorders = await repository.listForUser(primaryOwner!);
      const currentInstrumentIds = beforeConflictingReorders.watchlists[0]!.instruments.map((item) => item.id);
      const reorderResults = await Promise.all([
        repository.reorderInstrumentsForUser(
          primaryOwner!, primary.id, beforeConflictingReorders.revision, currentInstrumentIds,
        ),
        repository.reorderInstrumentsForUser(
          primaryOwner!, primary.id, beforeConflictingReorders.revision, [...currentInstrumentIds].reverse(),
        ),
      ]);
      assert.equal(reorderResults.filter((result) => result === "updated").length, 1);
      assert.equal(reorderResults.filter((result) => result === "concurrent_modification").length, 1);
      const afterConflictingReorders = await repository.listForUser(primaryOwner!);
      const finalInstrumentIds = afterConflictingReorders.watchlists[0]!.instruments.map((item) => item.id);
      assert.ok(
        JSON.stringify(finalInstrumentIds) === JSON.stringify(currentInstrumentIds)
        || JSON.stringify(finalInstrumentIds) === JSON.stringify([...currentInstrumentIds].reverse()),
      );

      assert.equal(
        await repository.removeInstrumentForUser(primaryOwner!, primary.id, "NSE", "INFY", now),
        "updated",
      );
      const afterRemoval = await repository.listForUser(primaryOwner!);
      assert.deepEqual(
        afterRemoval.watchlists[0]!.instruments.map((item) => `${item.exchange}:${item.symbol}`).sort(),
        ["BSE:INFY", "NSE:TCS"],
      );
      assert.equal(afterRemoval.watchlists[0]!.instrumentCount, 2);

      assert.equal(
        await repository.reorderWatchlistsForUser(
          primaryOwner!, afterRemoval.revision, [secondary.id, primary.id],
        ),
        "updated",
      );
      const afterWatchlistReorder = await repository.listForUser(primaryOwner!);
      assert.deepEqual(afterWatchlistReorder.watchlists.map((item) => item.id), [secondary.id, primary.id]);
      assert.equal(
        await repository.reorderWatchlistsForUser(
          primaryOwner!, afterRemoval.revision, [primary.id, secondary.id],
        ),
        "concurrent_modification",
      );

      assert.deepEqual((await repository.listForUser(secondaryOwner!)).watchlists.map((item) => item.name), ["Private"]);
      assert.equal(await repository.renameForUser(secondaryOwner!, primary.id, "Intrusion", "intrusion", now), "watchlist_not_found");
      assert.equal(await repository.deleteForUser(secondaryOwner!, primary.id), "watchlist_not_found");
      assert.equal(
        await repository.addInstrumentForUser(secondaryOwner!, primary.id, { exchange: "NSE", symbol: "RELIANCE" }, now),
        "watchlist_not_found",
      );
      assert.equal(
        await repository.reorderInstrumentsForUser(secondaryOwner!, primary.id, 1, []),
        "watchlist_not_found",
      );
      assert.equal(await repository.deleteForUser(primaryOwner!, "000000000000000000000000"), "watchlist_not_found");

      assert.equal(await repository.deleteForUser(primaryOwner!, secondary.id), "deleted");
      const afterDelete = await repository.listForUser(primaryOwner!);
      assert.deepEqual(afterDelete.watchlists.map((item) => item.id), [primary.id]);
      assert.equal((await WatchlistCollection.findOne({ userId: primaryOwner! }).lean().exec())?.watchlistCount, 1);
      assert.equal(await repository.deleteForUser(primaryOwner!, primary.id), "deleted");
      assert.deepEqual((await repository.listForUser(primaryOwner!)).watchlists, []);
      assert.equal((await WatchlistCollection.findOne({ userId: primaryOwner! }).lean().exec())?.watchlistCount, 0);
    });

    await context.test("prevents concurrent duplicates and recovers a real duplicate-key upsert through the injected collection", async () => {
      assert.equal(await repository.createForUser(primaryOwner!, "Concurrent", "concurrent", now), "created");
      const concurrentList = (await repository.listForUser(primaryOwner!)).watchlists[0]!;
      const additions = await Promise.all(
        Array.from({ length: 12 }, () => repository.addInstrumentForUser(
          primaryOwner!, concurrentList.id, { exchange: "NSE", symbol: "WIPRO" }, now,
        )),
      );
      assert.equal(additions.filter((result) => result === "updated").length, 1);
      assert.equal(additions.filter((result) => result === "duplicate_instrument").length, 11);
      const saved = await repository.listForUser(primaryOwner!);
      assert.equal(saved.watchlists[0]!.instruments.length, 1);
      assert.deepEqual(
        saved.watchlists[0]!.instruments.map((item) => `${item.exchange}:${item.symbol}`),
        ["NSE:WIPRO"],
      );

      let duplicateKeyObserved = false;
      let injectedRecoveryReads = 0;
      const actualCollection = WatchlistCollection;
      const injectedCollection = new Proxy(actualCollection, {
        get(target, property) {
          if (property === "findOne") {
            return (...args: Parameters<typeof target.findOne>) => {
              if (duplicateKeyObserved) injectedRecoveryReads += 1;
              return target.findOne(...args);
            };
          }
          if (property === "findOneAndUpdate") {
            return () => ({
              exec: async () => {
                await target.create({ userId: recoveryOwner });
                try {
                  return await target.collection.updateOne(
                    { userId: { $ne: recoveryOwner } },
                    {
                      $setOnInsert: {
                        userId: recoveryOwner,
                        revision: 0,
                        watchlistCount: 0,
                        watchlists: [],
                        createdAt: now,
                        updatedAt: now,
                      },
                    },
                    { upsert: true },
                  );
                } catch (error) {
                  if (isDuplicateKeyError(error)) duplicateKeyObserved = true;
                  throw error;
                }
              },
            });
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as typeof WatchlistCollection;
      const recoveryRepository = createMongooseWatchlistRepository(injectedCollection);
      assert.equal(await recoveryRepository.createForUser(recoveryOwner!, "Recovered", "recovered", now), "created");
      assert.equal(duplicateKeyObserved, true, "MongoDB must return E11000 for the conflicting unique owner upsert.");
      assert.equal(injectedRecoveryReads, 1, "Duplicate-key recovery must query the injected persistence collection.");
      const recovered = await recoveryRepository.listForUser(recoveryOwner!);
      assert.deepEqual(recovered.watchlists.map((item) => item.name), ["Recovered"]);
      assert.equal(await WatchlistCollection.countDocuments({ userId: recoveryOwner }).exec(), 1);
    });
  } catch (error) {
    hasTestFailure = true;
    testFailure = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (database && cleanupAuthorized) {
      try {
        await WatchlistCollection.deleteMany({ userId: { $in: ownerIds } }).exec();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (ownsTestConnection && database) {
      try {
        await disconnectFromTestDatabase();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      const errors = hasTestFailure ? [testFailure, ...cleanupErrors] : cleanupErrors;
      throw new AggregateError(errors, "Watchlist integration test or scoped cleanup failed.");
    }
  }
});
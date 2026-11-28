import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mongoose from "mongoose";
import { Portfolio } from "../../server/src/models/portfolio.model.ts";
import { initializePortfolio } from "../../server/src/services/portfolio-initialization.service.ts";
import {
  connectToTestDatabase,
  disconnectFromTestDatabase,
  prepareTestDatabase,
} from "../../server/src/test-database.ts";

const STARTING_CASH_PAISE = 100_000_000;

function isMongoDuplicateKeyError(
  error: unknown,
): error is { code: number; keyPattern?: Record<string, number> } {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

test("portfolio initialization persists correctly in MongoDB", async (context) => {
  const runId = randomUUID();
  const userIds = [
    `task-7e-portfolio-init-${runId}-initial`,
    `task-7e-portfolio-init-${runId}-idempotent`,
    `task-7e-portfolio-init-${runId}-isolation-a`,
    `task-7e-portfolio-init-${runId}-isolation-b`,
    `task-7e-portfolio-init-${runId}-unique`,
    `task-7e-portfolio-init-${runId}-concurrent`,
  ];
  let database: Awaited<ReturnType<typeof connectToTestDatabase>> | undefined;
  const ownsTestConnection = mongoose.connection.readyState === 0;
  let cleanupAuthorized = false;
  let testFailure: unknown;
  let hasTestFailure = false;

  try {
    assert.equal(ownsTestConnection, true, "The test requires an unused default Mongoose connection.");
    database = await connectToTestDatabase();
    const preexistingOwners = await Portfolio.find({ userId: { $in: userIds } })
      .select({ userId: 1 })
      .lean()
      .exec();
    assert.deepEqual(preexistingOwners, [], "The unique run namespace must be unused before creating test data.");
    cleanupAuthorized = true;
    await prepareTestDatabase();

    await context.test("creates and persists the starting portfolio", async () => {
      const userId = userIds[0];
      await initializePortfolio(userId);

      const portfolio = await Portfolio.findOne({ userId }).exec();
      assert.ok(portfolio);
      assert.equal(portfolio.availableCashPaise, STARTING_CASH_PAISE);
      assert.equal(portfolio.reservedCashPaise, 0);
      assert.equal(portfolio.lastResetAt, null);
      assert.equal(portfolio.userId, userId);
    });

    await context.test("preserves existing balances and timestamps on repeat initialization", async () => {
      const userId = userIds[1];
      await initializePortfolio(userId);

      const original = await Portfolio.findOne({ userId }).exec();
      assert.ok(original);
      const originalCreatedAt = original.createdAt.getTime();
      const originalUpdatedAt = original.updatedAt.getTime();

      const update = await Portfolio.updateOne(
        { userId },
        { $set: { availableCashPaise: 73_250_000, reservedCashPaise: 4_000_000 } },
        { timestamps: false },
      ).exec();
      assert.equal(update.matchedCount, 1);

      await initializePortfolio(userId);
      const persisted = await Portfolio.findOne({ userId }).exec();
      assert.ok(persisted);
      assert.equal(persisted.availableCashPaise, 73_250_000);
      assert.equal(persisted.reservedCashPaise, 4_000_000);
      assert.equal(persisted.createdAt.getTime(), originalCreatedAt);
      assert.equal(persisted.updatedAt.getTime(), originalUpdatedAt);
    });

    await context.test("isolates portfolios and balances by user ID", async () => {
      const firstUserId = userIds[2];
      const secondUserId = userIds[3];
      await Promise.all([initializePortfolio(firstUserId), initializePortfolio(secondUserId)]);

      const update = await Portfolio.updateOne(
        { userId: firstUserId },
        { $set: { availableCashPaise: 61_000_000 } },
        { timestamps: false },
      ).exec();
      assert.equal(update.matchedCount, 1);

      const [first, second] = await Promise.all([
        Portfolio.findOne({ userId: firstUserId }).exec(),
        Portfolio.findOne({ userId: secondUserId }).exec(),
      ]);
      assert.ok(first);
      assert.ok(second);
      assert.notEqual(first._id.toString(), second._id.toString());
      assert.equal(first.userId, firstUserId);
      assert.equal(first.availableCashPaise, 61_000_000);
      assert.equal(second.userId, secondUserId);
      assert.equal(second.availableCashPaise, STARTING_CASH_PAISE);
      assert.equal(
        await Portfolio.countDocuments({ userId: { $in: [firstUserId, secondUserId] } }).exec(),
        2,
      );
    });

    await context.test("enforces the actual unique userId index", async () => {
      const userId = userIds[4];
      await initializePortfolio(userId);

      const indexes = await Portfolio.collection.listIndexes().toArray();
      const userIdIndex = indexes.find((index) => index.name === "uniq_portfolios_userId");
      assert.ok(userIdIndex);
      assert.equal(userIdIndex.unique, true);
      assert.deepEqual(userIdIndex.key, { userId: 1 });

      await assert.rejects(
        new Portfolio({
          userId,
          availableCashPaise: STARTING_CASH_PAISE,
          reservedCashPaise: 0,
          lastResetAt: null,
        }).save(),
        (error: unknown) => {
          if (!isMongoDuplicateKeyError(error)) return false;
          assert.deepEqual(error.keyPattern, { userId: 1 });
          return true;
        },
      );
    });

    await context.test("creates exactly one correctly initialized portfolio under concurrency", async () => {
      const userId = userIds[5];
      await Promise.all(
        Array.from({ length: 5 }, () => initializePortfolio(userId)),
      );

      assert.equal(await Portfolio.countDocuments({ userId }).exec(), 1);
      const portfolio = await Portfolio.findOne({ userId }).exec();
      assert.ok(portfolio);
      assert.equal(portfolio.userId, userId);
      assert.equal(portfolio.availableCashPaise, STARTING_CASH_PAISE);
      assert.equal(portfolio.reservedCashPaise, 0);
      assert.equal(portfolio.lastResetAt, null);
    });
  } catch (error) {
    hasTestFailure = true;
    testFailure = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (database && cleanupAuthorized) {
      try {
        await Portfolio.deleteMany({ userId: { $in: userIds } }).exec();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    if (ownsTestConnection) {
      try {
        await disconnectFromTestDatabase();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    if (cleanupErrors.length > 0) {
      const errors = hasTestFailure ? [testFailure, ...cleanupErrors] : cleanupErrors;
      throw new AggregateError(errors, "Portfolio integration test or cleanup failed.");
    }
  }
});

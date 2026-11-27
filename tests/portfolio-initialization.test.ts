import assert from "node:assert/strict";
import test from "node:test";
import { Portfolio, type PortfolioDocument } from "../server/src/models/portfolio.model.ts";
import { createPortfolioInitializationService } from "../server/src/services/portfolio-initialization.service.ts";

const FIXED_NOW = new Date("2025-05-20T12:00:00.000Z");

function makePortfolio(userId: string, values: Partial<PortfolioDocument> = {}): PortfolioDocument {
  return new Portfolio({
    userId,
    availableCashPaise: 100_000_000,
    reservedCashPaise: 0,
    lastResetAt: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...values,
  });
}

function createMemoryService() {
  const portfolios = new Map<string, PortfolioDocument>();
  let lastUpdate: unknown;
  let indexCalls = 0;
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => { indexCalls += 1; },
    findOneAndUpdate: async (userId, update) => {
      lastUpdate = update;
      const existing = portfolios.get(userId);
      if (existing) return existing;
      const created = makePortfolio(userId, update.$setOnInsert);
      portfolios.set(userId, created);
      return created;
    },
    findOne: async (userId) => portfolios.get(userId) ?? null,
    now: () => FIXED_NOW,
  });
  return {
    service,
    portfolios,
    getIndexCalls: () => indexCalls,
    getLastUpdate: () => lastUpdate,
  };
}

test("first initialization returns the starting balance and zero reserved cash", async () => {
  const { service } = createMemoryService();
  const portfolio = await service("auth-user-1");

  assert.equal(portfolio.userId, "auth-user-1");
  assert.equal(portfolio.currency, "INR");
  assert.equal(portfolio.availableCashPaise, 100_000_000);
  assert.equal(portfolio.reservedCashPaise, 0);
  assert.equal(portfolio.lastResetAt, null);
  assert.equal(portfolio.updatedAt, FIXED_NOW);
});

test("repeated initialization preserves an existing balance and timestamps", async () => {
  const { service, portfolios, getLastUpdate } = createMemoryService();
  const original = await service("auth-user-1");
  original.availableCashPaise = 73_250_000;
  original.reservedCashPaise = 4_000_000;
  original.lastResetAt = new Date("2025-05-19T12:00:00.000Z");
  original.updatedAt = new Date("2025-05-21T12:00:00.000Z");
  original.createdAt = new Date("2024-01-02T03:04:05.000Z");

  const repeated = await service("auth-user-1");
  assert.strictEqual(repeated, original);
  assert.equal(repeated.availableCashPaise, 73_250_000);
  assert.equal(repeated.reservedCashPaise, 4_000_000);
  assert.equal(repeated.lastResetAt?.toISOString(), "2025-05-19T12:00:00.000Z");
  assert.equal(repeated.updatedAt.toISOString(), "2025-05-21T12:00:00.000Z");
  assert.equal(repeated.createdAt.toISOString(), "2024-01-02T03:04:05.000Z");
  assert.deepEqual(getLastUpdate(), {
    $setOnInsert: {
      userId: "auth-user-1",
      currency: "INR",
      availableCashPaise: 100_000_000,
      reservedCashPaise: 0,
      lastResetAt: null,
      updatedAt: FIXED_NOW,
    },
  });
  assert.equal(portfolios.size, 1);
});

test("different user IDs receive separate portfolios", async () => {
  const { service, portfolios } = createMemoryService();
  const first = await service("auth-user-1");
  const second = await service("auth-user-2");

  assert.notStrictEqual(first, second);
  assert.equal(portfolios.size, 2);
  assert.equal(first.userId, "auth-user-1");
  assert.equal(second.userId, "auth-user-2");
});

test("empty and whitespace-only user IDs are rejected before database operations", async () => {
  const { service, getIndexCalls } = createMemoryService();

  await assert.rejects(service(""), /valid user ID/);
  await assert.rejects(service(" \t\n "), /valid user ID/);
  assert.equal(getIndexCalls(), 0);
});

test("duplicate-key race recovery returns the existing portfolio for that user", async () => {
  const duplicateKeyError = Object.assign(new Error("duplicate key"), {
    code: 11000,
    keyPattern: { userId: 1 },
  });
  const existing = makePortfolio("auth-user-1", { availableCashPaise: 12_345_678 });
  let lookedUpUserId = "";
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => undefined,
    findOneAndUpdate: async () => { throw duplicateKeyError; },
    findOne: async (userId) => { lookedUpUserId = userId; return existing; },
    now: () => FIXED_NOW,
  });

  assert.strictEqual(await service("auth-user-1"), existing);
  assert.equal(lookedUpUserId, "auth-user-1");
});

test("duplicate-key error without an existing portfolio is re-thrown", async () => {
  const duplicateKeyError = Object.assign(new Error("duplicate key"), {
    code: 11000,
    keyPattern: { userId: 1 },
  });
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => undefined,
    findOneAndUpdate: async () => { throw duplicateKeyError; },
    findOne: async () => null,
    now: () => FIXED_NOW,
  });

  await assert.rejects(service("auth-user-1"), (error) => error === duplicateKeyError);
});

test("duplicate-key errors for other keys propagate without a fallback lookup", async () => {
  const duplicateKeyError = Object.assign(new Error("duplicate key"), {
    code: 11000,
    keyPattern: { unrelatedField: 1 },
  });
  let lookupCalled = false;
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => undefined,
    findOneAndUpdate: async () => { throw duplicateKeyError; },
    findOne: async () => {
      lookupCalled = true;
      return makePortfolio("auth-user-1");
    },
    now: () => FIXED_NOW,
  });

  await assert.rejects(service("auth-user-1"), (error) => error === duplicateKeyError);
  assert.equal(lookupCalled, false);
});

test("unrelated database errors propagate without a fallback lookup", async () => {
  const databaseError = new Error("database unavailable");
  let lookupCalled = false;
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => undefined,
    findOneAndUpdate: async () => { throw databaseError; },
    findOne: async () => { lookupCalled = true; return null; },
    now: () => FIXED_NOW,
  });

  await assert.rejects(service("auth-user-1"), (error) => error === databaseError);
  assert.equal(lookupCalled, false);
});

test("concurrent callers share pending index initialization before upserting", async () => {
  const events: string[] = [];
  let releaseIndexes!: () => void;
  const indexesReady = new Promise<void>((resolve) => { releaseIndexes = resolve; });
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => { events.push("index-start"); await indexesReady; events.push("index-ready"); },
    findOneAndUpdate: async (userId, update, options) => {
      events.push("upsert");
      assert.equal(options.upsert, true);
      assert.equal(options.new, true);
      assert.deepEqual(options.timestamps, { updatedAt: false });
      assert.deepEqual(update.$setOnInsert, {
        userId,
        currency: "INR",
        availableCashPaise: 100_000_000,
        reservedCashPaise: 0,
        lastResetAt: null,
        updatedAt: FIXED_NOW,
      });
      return makePortfolio(userId, update.$setOnInsert);
    },
    findOne: async () => null,
    now: () => FIXED_NOW,
  });

  const firstInitialization = service("auth-user-1");
  const secondInitialization = service("auth-user-1");
  await Promise.resolve();
  assert.deepEqual(events, ["index-start"]);

  releaseIndexes();
  await Promise.all([firstInitialization, secondInitialization]);
  await service("auth-user-1");

  assert.deepEqual(events, ["index-start", "index-ready", "upsert", "upsert", "upsert"]);
});

test("a failed index setup is propagated and can be retried", async () => {
  const indexError = new Error("index creation failed");
  let attempts = 0;
  const service = createPortfolioInitializationService({
    ensureIndexes: async () => { attempts += 1; if (attempts === 1) throw indexError; },
    findOneAndUpdate: async (userId, update) => makePortfolio(userId, update.$setOnInsert),
    findOne: async () => null,
    now: () => FIXED_NOW,
  });

  await assert.rejects(service("auth-user-1"), (error) => error === indexError);
  assert.equal((await service("auth-user-1")).userId, "auth-user-1");
  assert.equal(attempts, 2);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { ClientSession } from "mongoose";
import type { PositionDocument } from "../server/src/models/position.model.ts";
import {
  createPositionPersistenceService,
  PositionPersistenceError,
} from "../server/src/services/position-persistence.service.ts";

const USER_A = "auth-user-a";
const USER_B = "auth-user-b";
const SESSION = { inTransaction: () => true } as unknown as ClientSession;

type Row = {
  userId: string;
  exchange: "NSE" | "BSE";
  symbol: string;
  quantity: number;
  reservedQuantity: number;
  costBasisPaise: number;
};

function identityKey(input: { userId: string; exchange: string; symbol: string }): string {
  return `${input.userId}|${input.exchange}|${input.symbol}`;
}

function createFixture(options: {
  forceCompareAndSetFailure?: boolean;
  forceDuplicateOnCreate?: boolean;
} = {}) {
  const rows = new Map<string, Row>();
  const sessions: ClientSession[] = [];
  let indexCalls = 0;
  const service = createPositionPersistenceService({
    ensureIndexes: async () => { indexCalls += 1; },
    findOne: async (identity, session) => {
      sessions.push(session);
      return (rows.get(identityKey(identity)) as unknown as PositionDocument | undefined) ?? null;
    },
    findForUser: async (userId, session) => {
      sessions.push(session);
      return [...rows.values()]
        .filter((row) => row.userId === userId)
        .map((row) => row as unknown as PositionDocument);
    },
    findForUserReadOnly: async (userId) => [...rows.values()]
      .filter((row) => row.userId === userId)
      .map((row) => row as unknown as PositionDocument),
    create: async (identity, state, session) => {
      sessions.push(session);
      const key = identityKey(identity);
      if (options.forceDuplicateOnCreate || rows.has(key)) {
        throw Object.assign(new Error("duplicate key"), {
          code: 11000,
          keyPattern: { userId: 1, exchange: 1, symbol: 1 },
        });
      }
      rows.set(key, { ...identity, ...state, reservedQuantity: 0 });
    },
    compareAndSet: async (identity, expected, next, session) => {
      sessions.push(session);
      if (options.forceCompareAndSetFailure) return false;
      const row = rows.get(identityKey(identity));
      if (
        !row ||
        row.quantity !== expected.quantity ||
        row.costBasisPaise !== expected.costBasisPaise ||
        (expected.reservedQuantity !== undefined && (row.reservedQuantity ?? 0) !== expected.reservedQuantity) ||
        (expected.minimumQuantity !== undefined && row.quantity < expected.minimumQuantity)
      ) return false;
      rows.set(identityKey(identity), { ...row, ...next });
      return true;
    },
    deleteIfUnchanged: async (identity, expected, session) => {
      sessions.push(session);
      const key = identityKey(identity);
      const row = rows.get(key);
      if (
        !row ||
        row.quantity !== expected.quantity ||
        row.costBasisPaise !== expected.costBasisPaise ||
        (expected.reservedQuantity !== undefined && (row.reservedQuantity ?? 0) !== expected.reservedQuantity) ||
        expected.minimumQuantity === undefined ||
        row.quantity < expected.minimumQuantity
      ) return false;
      rows.delete(key);
      return true;
    },
  });
  return { service, rows, sessions, getIndexCalls: () => indexCalls };
}

test("position persistence requires preparation and an active ClientSession", async () => {
  const fixture = createFixture();
  await assert.rejects(
    fixture.service.findForUser(USER_A, SESSION),
    (error: unknown) => error instanceof PositionPersistenceError && error.code === "indexes_not_ready",
  );
  await fixture.service.prepare();
  assert.equal(fixture.getIndexCalls(), 1);
  await assert.rejects(
    fixture.service.findForUser(USER_A, {} as ClientSession),
    (error: unknown) => error instanceof PositionPersistenceError && error.code === "transaction_required",
  );
});

test("position identity is scoped by user, exchange, and normalized symbol", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  assert.equal((await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "nse", symbol: " reliance ", quantity: 1, executionPricePaise: 100,
  }, SESSION)).kind, "created");
  assert.equal((await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "BSE", symbol: "RELIANCE", quantity: 2, executionPricePaise: 200,
  }, SESSION)).kind, "created");
  assert.equal((await fixture.service.addPositionForPurchase({
    userId: USER_B, exchange: "NSE", symbol: "RELIANCE", quantity: 3, executionPricePaise: 300,
  }, SESSION)).kind, "created");

  assert.equal(fixture.rows.size, 3);
  assert.equal((await fixture.service.findByIdentity({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE",
  }, SESSION))?.quantity, 1);
  assert.equal((await fixture.service.findForUser(USER_A, SESSION)).length, 2);
  assert.ok(fixture.sessions.every((session) => session === SESSION));
});

test("read-only position listing is user-scoped and does not require a transaction session", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2, executionPricePaise: 100,
  }, SESSION);
  await fixture.service.addPositionForPurchase({
    userId: USER_B, exchange: "BSE", symbol: "TCS", quantity: 3, executionPricePaise: 200,
  }, SESSION);
  const sessionsBeforeRead = fixture.sessions.length;

  const positions = await fixture.service.listForUserReadOnly(USER_A);

  assert.equal(positions.length, 1);
  assert.equal(positions[0]?.userId, USER_A);
  assert.equal(positions[0]?.symbol, "RELIANCE");
  assert.equal(fixture.sessions.length, sessionsBeforeRead);
});

test("purchase and sale updates affect only the exact owner, exchange, and symbol identity", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  for (const position of [
    { userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2, executionPricePaise: 100 },
    { userId: USER_B, exchange: "NSE", symbol: "RELIANCE", quantity: 7, executionPricePaise: 200 },
    { userId: USER_A, exchange: "BSE", symbol: "RELIANCE", quantity: 9, executionPricePaise: 300 },
    { userId: USER_A, exchange: "NSE", symbol: "TCS", quantity: 11, executionPricePaise: 400 },
  ]) {
    assert.equal((await fixture.service.addPositionForPurchase(position, SESSION)).kind, "created");
  }

  assert.equal((await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3, executionPricePaise: 500,
  }, SESSION)).kind, "updated");
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.quantity, 5);
  assert.equal(fixture.rows.get(`${USER_B}|NSE|RELIANCE`)?.quantity, 7);
  assert.equal(fixture.rows.get(`${USER_A}|BSE|RELIANCE`)?.quantity, 9);
  assert.equal(fixture.rows.get(`${USER_A}|NSE|TCS`)?.quantity, 11);

  assert.equal((await fixture.service.removePositionForSale({
    userId: USER_B, exchange: "BSE", symbol: "TCS", quantity: 1,
  }, SESSION)).kind, "position_not_found");
  assert.equal((await fixture.service.removePositionForSale({
    userId: USER_B, exchange: "NSE", symbol: "RELIANCE", quantity: 2,
  }, SESSION)).kind, "updated");
  assert.equal(fixture.rows.get(`${USER_B}|NSE|RELIANCE`)?.quantity, 5);
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.quantity, 5);
  assert.equal(fixture.rows.get(`${USER_A}|BSE|RELIANCE`)?.quantity, 9);
  assert.equal(fixture.rows.get(`${USER_A}|NSE|TCS`)?.quantity, 11);
});

test("purchase position updates reuse weighted-average cost basis without lost increments", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  const first = await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2, executionPricePaise: 5_000,
  }, SESSION);
  const second = await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3, executionPricePaise: 7_000,
  }, SESSION);

  assert.deepEqual(first, { kind: "created", position: { quantity: 2, costBasisPaise: 10_000 } });
  assert.deepEqual(second, { kind: "updated", position: { quantity: 5, costBasisPaise: 31_000 } });
});

test("position sale uses conditional quantity and weighted-average basis updates", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 5, executionPricePaise: 6_200,
  }, SESSION);

  const partial = await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2,
  }, SESSION);
  assert.deepEqual(partial, { kind: "updated", position: { quantity: 3, costBasisPaise: 18_600 } });

  const full = await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3,
  }, SESSION);
  assert.deepEqual(full, { kind: "deleted" });
  assert.equal(fixture.rows.size, 0);
});

test("sale refuses missing and insufficient positions without writing", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  assert.deepEqual(await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1,
  }, SESSION), { kind: "position_not_found" });

  await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1, executionPricePaise: 100,
  }, SESSION);
  assert.deepEqual(await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2,
  }, SESSION), { kind: "insufficient_quantity" });
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.quantity, 1);
});

test("conditional update conflicts never overwrite a concurrent position state", async () => {
  const fixture = createFixture({ forceCompareAndSetFailure: true });
  await fixture.service.prepare();
  fixture.rows.set(`${USER_A}|NSE|RELIANCE`, {
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2, reservedQuantity: 0, costBasisPaise: 500,
  });

  assert.deepEqual(await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1, executionPricePaise: 100,
  }, SESSION), { kind: "concurrent_update" });
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.quantity, 2);
});

test("sale compare-and-set conflict does not decrement a concurrently changed position", async () => {
  const fixture = createFixture({ forceCompareAndSetFailure: true });
  await fixture.service.prepare();
  fixture.rows.set(`${USER_A}|NSE|RELIANCE`, {
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3, reservedQuantity: 0, costBasisPaise: 900,
  });

  assert.deepEqual(await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1,
  }, SESSION), { kind: "concurrent_update" });
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.quantity, 3);
});

test("reserved shares are conditional, unavailable to market sells, and released exactly once", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 5, executionPricePaise: 100,
  }, SESSION);

  assert.deepEqual(await fixture.service.reserveShares({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3,
  }, SESSION), { kind: "updated", position: { quantity: 5, costBasisPaise: 500 } });
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.reservedQuantity, 3);
  assert.deepEqual(await fixture.service.reserveShares({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3,
  }, SESSION), { kind: "insufficient_quantity" });
  assert.deepEqual(await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3,
  }, SESSION), { kind: "insufficient_quantity" });
  assert.equal((await fixture.service.removePositionForSale({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 2,
  }, SESSION)).kind, "updated");
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.reservedQuantity, 3);
  assert.deepEqual(await fixture.service.releaseReservedShares({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 3,
  }, SESSION), { kind: "updated", position: { quantity: 3, costBasisPaise: 300 } });
  assert.equal(fixture.rows.get(`${USER_A}|NSE|RELIANCE`)?.reservedQuantity, 0);
  assert.deepEqual(await fixture.service.releaseReservedShares({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1,
  }, SESSION), { kind: "invalid_position_state" });
});

test("unique position-index race is returned as a non-success conflict", async () => {
  const fixture = createFixture({ forceDuplicateOnCreate: true });
  await fixture.service.prepare();
  assert.deepEqual(await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1, executionPricePaise: 100,
  }, SESSION), { kind: "concurrent_update" });
  assert.equal(fixture.rows.size, 0);
});

test("purchase creation duplicate-key race and invalid arithmetic fail safely", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 1, executionPricePaise: 100,
  }, SESSION);

  assert.deepEqual(await fixture.service.addPositionForPurchase({
    userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: Number.MAX_SAFE_INTEGER,
    executionPricePaise: 100,
  }, SESSION), { kind: "invalid_position_state" });
  assert.deepEqual(await fixture.service.addPositionForPurchase({
    userId: "", exchange: "NSE", symbol: "RELIANCE", quantity: 1, executionPricePaise: 100,
  }, SESSION), { kind: "invalid_identity" });
});
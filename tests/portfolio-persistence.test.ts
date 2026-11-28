import assert from "node:assert/strict";
import test from "node:test";
import type { ClientSession } from "mongoose";
import { Portfolio, type PortfolioDocument } from "../server/src/models/portfolio.model.ts";
import {
  createPortfolioPersistenceService,
  PortfolioPersistenceError,
} from "../server/src/services/portfolio-persistence.service.ts";

const USER_A = "auth-user-a";
const SESSION = { inTransaction: () => true } as unknown as ClientSession;

function createFixture(initialCashPaise = 100_000_000) {
  let cashPaise = initialCashPaise;
  let indexCalls = 0;
  const observed: { userId: string; guard: { minimum: number; maximum: number }; delta: number; session: ClientSession }[] = [];
  const service = createPortfolioPersistenceService({
    ensureIndexes: async () => { indexCalls += 1; },
    findByUser: async (userId, session) => {
      assert.equal(session, SESSION);
      return new Portfolio({ userId, currency: "INR", availableCashPaise: cashPaise }) as PortfolioDocument;
    },
    updateAvailableCash: async (userId, guard, deltaPaise, session) => {
      observed.push({ userId, guard, delta: deltaPaise, session });
      if (cashPaise < guard.minimum || cashPaise > guard.maximum) return false;
      cashPaise += deltaPaise;
      return true;
    },
  });
  return {
    service,
    observed,
    getCash: () => cashPaise,
    getIndexCalls: () => indexCalls,
  };
}

test("portfolio cash persistence requires prepared indexes and an active transaction", async () => {
  const fixture = createFixture();
  await assert.rejects(
    fixture.service.debitAvailableCash(USER_A, 1, SESSION),
    (error: unknown) => error instanceof PortfolioPersistenceError && error.code === "indexes_not_ready",
  );
  await fixture.service.prepare();
  assert.equal(fixture.getIndexCalls(), 1);
  await assert.rejects(
    fixture.service.debitAvailableCash(USER_A, 1, {} as ClientSession),
    (error: unknown) => error instanceof PortfolioPersistenceError && error.code === "transaction_required",
  );
});

test("portfolio reads are scoped to the authenticated user and share the transaction session", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  const portfolio = await fixture.service.findForUser(USER_A, SESSION);
  assert.equal(portfolio?.userId, USER_A);
  assert.equal(portfolio?.currency, "INR");
  assert.equal(portfolio?.availableCashPaise, 100_000_000);
});

test("conditional debit checks the current available cash in the database filter", async () => {
  const fixture = createFixture(50_000);
  await fixture.service.prepare();
  assert.deepEqual(await fixture.service.debitAvailableCash(USER_A, 30_000, SESSION), { kind: "updated" });
  assert.deepEqual(await fixture.service.debitAvailableCash(USER_A, 25_000, SESSION), {
    kind: "insufficient_or_missing_portfolio",
  });
  assert.equal(fixture.getCash(), 20_000);
  assert.deepEqual(fixture.observed[0], {
    userId: USER_A,
    guard: { minimum: 30_000, maximum: Number.MAX_SAFE_INTEGER },
    delta: -30_000,
    session: SESSION,
  });
});

test("concurrent conditional debits cannot overspend in the atomic repository contract", async () => {
  const fixture = createFixture(100_000);
  await fixture.service.prepare();
  const results = await Promise.all([
    fixture.service.debitAvailableCash(USER_A, 70_000, SESSION),
    fixture.service.debitAvailableCash(USER_A, 40_000, SESSION),
  ]);
  assert.equal(results.filter((result) => result.kind === "updated").length, 1);
  assert.ok(fixture.getCash() >= 0);
});

test("cash credit is user-scoped and rejects safe-integer overflow", async () => {
  const fixture = createFixture(Number.MAX_SAFE_INTEGER - 5);
  await fixture.service.prepare();
  assert.deepEqual(await fixture.service.creditAvailableCash(USER_A, 10, SESSION), {
    kind: "missing_portfolio_or_cash_overflow",
  });
  assert.deepEqual(await fixture.service.creditAvailableCash("", 1, SESSION), { kind: "invalid_user_id" });
  assert.deepEqual(await fixture.service.creditAvailableCash(USER_A, 0, SESSION), { kind: "invalid_amount" });
  assert.equal(fixture.observed.length, 1);
  assert.equal(fixture.observed[0]?.userId, USER_A);
  assert.equal(fixture.observed[0]?.session, SESSION);
  assert.equal(fixture.observed[0]?.guard.maximum, Number.MAX_SAFE_INTEGER - 10);
  assert.equal(fixture.getCash(), Number.MAX_SAFE_INTEGER - 5);
});

test("database failures become sanitized typed errors and never report a successful mutation", async () => {
  const fixture = createPortfolioPersistenceService({
    ensureIndexes: async () => undefined,
    findByUser: async () => null,
    updateAvailableCash: async () => { throw new Error("private database details"); },
  });
  await fixture.prepare();
  await assert.rejects(
    fixture.debitAvailableCash(USER_A, 1, SESSION),
    (error: unknown) => {
      assert(error instanceof PortfolioPersistenceError);
      assert.equal(error.code, "persistence_failure");
      assert.doesNotMatch(error.message, /private|database/i);
      return true;
    },
  );
});

test("cash reservation atomically transfers available balance and releases only held amounts", async () => {
  let availableCashPaise = 5_000;
  let reservedCashPaise = 0;
  const service = createPortfolioPersistenceService({
    ensureIndexes: async () => undefined,
    findByUser: async (userId) => new Portfolio({
      userId,
      currency: "INR",
      availableCashPaise,
      reservedCashPaise,
    }) as PortfolioDocument,
    updateAvailableCash: async () => false,
    transferCash: async (_userId, fromField, toField, amountPaise, session) => {
      assert.equal(session, SESSION);
      const balances = { availableCashPaise, reservedCashPaise };
      if (balances[fromField] < amountPaise || balances[toField] + amountPaise > Number.MAX_SAFE_INTEGER) return false;
      if (fromField === "availableCashPaise") availableCashPaise -= amountPaise;
      else reservedCashPaise -= amountPaise;
      if (toField === "availableCashPaise") availableCashPaise += amountPaise;
      else reservedCashPaise += amountPaise;
      return true;
    },
  });
  await service.prepare();
  assert.deepEqual(await service.reserveAvailableCash(USER_A, 3_000, SESSION), { kind: "updated" });
  assert.deepEqual({ availableCashPaise, reservedCashPaise }, { availableCashPaise: 2_000, reservedCashPaise: 3_000 });
  assert.deepEqual(await service.reserveAvailableCash(USER_A, 2_001, SESSION), { kind: "insufficient_or_missing_portfolio" });
  assert.deepEqual(await service.releaseReservedCash(USER_A, 2_000, SESSION), { kind: "updated" });
  assert.deepEqual({ availableCashPaise, reservedCashPaise }, { availableCashPaise: 4_000, reservedCashPaise: 1_000 });
  assert.deepEqual(await service.releaseReservedCash(USER_A, 1_001, SESSION), { kind: "insufficient_or_missing_portfolio" });
  assert.deepEqual({ availableCashPaise, reservedCashPaise }, { availableCashPaise: 4_000, reservedCashPaise: 1_000 });
});
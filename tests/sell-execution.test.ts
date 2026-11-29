import assert from "node:assert/strict";
import test from "node:test";
import { Types, type ClientSession } from "mongoose";
import { calculateGrossExecutionValuePaise } from "../server/src/domain/trade-execution.ts";
import { createMarketOrderRequestFingerprint } from "../server/src/domain/order-idempotency.ts";
import { validateMarketOrderRequest } from "../server/src/domain/market-order-request.ts";
import { INDIAN_EXCHANGE_TIME_ZONE, type ExchangeSessionCalendar } from "../server/src/domain/exchange-session.ts";
import type { PortfolioDocument } from "../server/src/models/portfolio.model.ts";
import type { PositionDocument } from "../server/src/models/position.model.ts";
import { createPortfolioPersistenceService } from "../server/src/services/portfolio-persistence.service.ts";
import { createPositionPersistenceService } from "../server/src/services/position-persistence.service.ts";
import {
  createMarketOrderEligibilityService,
  getRevalidatedMarketOrderEligibilityResult as getRevalidatedEligibility,
  type MarketOrderEligibilityReason,
} from "../server/src/services/market-order-eligibility.service.ts";
import type {
  IdempotencyClaim,
  IdempotencyClaimResult,
  IdempotencyFinalizationResult,
} from "../server/src/services/order-idempotency.service.ts";
import { MongoTransactionError } from "../server/src/services/mongo-transaction.service.ts";
import type { OrderLifecycleExecutionResult, OrderLifecycleResult } from "../server/src/services/order-lifecycle.service.ts";
import { createSellExecutionService } from "../server/src/services/sell-execution.service.ts";
import type { ValidatedMarketOrderRequest } from "../server/src/domain/trading.types.ts";

const USER_ID = "sell-test-user";
const OTHER_USER_ID = "another-sell-user";
const IDEMPOTENCY_KEY = "sell-test-key-0001";
const NOW = new Date("2026-01-05T04:00:00.000Z");
const SESSION = { inTransaction: () => true } as unknown as ClientSession;
const INITIAL_CASH_PAISE = 5_000;
const PRICE_PAISE = 25_025;

type TestPosition = {
  userId: string;
  exchange: "NSE" | "BSE";
  symbol: string;
  quantity: number;
  reservedQuantity?: number;
  costBasisPaise: number;
};

type TestOrder = {
  orderId: string;
  idempotencyRecordId: string;
  userId: string;
  exchange: string;
  symbol: string;
  side: "SELL";
  quantity: number;
  filledQuantity: number;
  status: "PENDING" | "FILLED" | "REJECTED";
  rejectionCode?: string;
};

type IdempotencyRecord = {
  claim: IdempotencyClaim;
  status: "in_progress" | "completed" | "rejected";
  resultReference?: string;
  rejectionCode?: string;
};

type FixtureOptions = {
  cashPaise?: number;
  noPortfolio?: boolean;
  invalidPortfolio?: boolean;
  position?: Omit<TestPosition, "userId" | "symbol"> & { userId?: string; symbol?: string };
  expiredReservedShares?: number;
  eligibilityReason?: MarketOrderEligibilityReason;
  quoteMode?: "realtime" | "delayed";
  transactionNow?: Date;
  failAt?: "order_create" | "position_update" | "trade_create" | "idempotency_finalize";
  forceCreditFailure?: boolean;
  transactionError?: MongoTransactionError;
  unknownCommit?: boolean;
  sessionAtRevalidation?: "closed" | "unknown" | "unavailable";
};

function request(
  exchange: "NSE" | "BSE" = "NSE",
  quantity = 3,
  side: "BUY" | "SELL" = "SELL",
): ValidatedMarketOrderRequest {
  const result = validateMarketOrderRequest({
    exchange,
    symbol: "reliance",
    side,
    orderType: "MARKET",
    quantity,
  });
  if (!result.success) throw new Error("SELL test request fixture must be valid.");
  return result.request;
}

function calendar(): ExchangeSessionCalendar {
  return {
    resolveSession: (exchange) => ({
      status: "known",
      exchange,
      timeZone: INDIAN_EXCHANGE_TIME_ZONE,
      tradingDate: "2026-01-05",
      tradingDay: true,
      regularSession: {
        opensAt: new Date("2026-01-05T03:45:00.000Z"),
        closesAt: new Date("2026-01-05T10:00:00.000Z"),
      },
      currentSession: "regular_continuous",
    }),
  };
}

function positionKey(position: Pick<TestPosition, "userId" | "exchange" | "symbol">): string {
  return `${position.userId}|${position.exchange}|${position.symbol}`;
}

function createFixture(options: FixtureOptions = {}) {
  const state: {
    portfolio: {
      userId: string;
      currency: "INR";
      availableCashPaise: number;
      reservedCashPaise: number;
    } | null;
    positions: Map<string, TestPosition>;
    orders: TestOrder[];
    trades: Array<Record<string, unknown>>;
    inTransaction: boolean;
  } = {
    portfolio: options.noPortfolio ? null : {
      userId: options.invalidPortfolio ? OTHER_USER_ID : USER_ID,
      currency: "INR",
      availableCashPaise: options.cashPaise ?? INITIAL_CASH_PAISE,
      reservedCashPaise: 0,
    },
    positions: new Map(),
    orders: [],
    trades: [],
    inTransaction: false,
  };
  if (options.position) {
    const position: TestPosition = {
      userId: options.position.userId ?? USER_ID,
      exchange: options.position.exchange,
      symbol: options.position.symbol ?? "RELIANCE",
      quantity: options.position.quantity,
      ...(options.position.reservedQuantity === undefined ? {} : { reservedQuantity: options.position.reservedQuantity }),
      costBasisPaise: options.position.costBasisPaise,
    };
    state.positions.set(positionKey(position), position);
  }

  const records = new Map<string, IdempotencyRecord>();
  const calls = { claim: 0, eligibility: 0, sessionRevalidation: 0, calendar: 0, transaction: 0, expiryProcessing: 0 };
  const operationSessions: ClientSession[] = [];
  const timeline: string[] = [];
  let activeEligibilityService: ReturnType<typeof createMarketOrderEligibilityService> | undefined;
  let transactionTail: Promise<void> = Promise.resolve();

  function recordForClaim(claim: IdempotencyClaim): IdempotencyRecord | undefined {
    return [...records.values()].find((record) => record.claim.recordId === claim.recordId);
  }

  function checkSession(session: ClientSession): void {
    operationSessions.push(session);
    if (session !== SESSION) throw new Error("SELL operation did not use the transaction session.");
  }

  const portfolio = createPortfolioPersistenceService({
    ensureIndexes: async () => {},
    findByUser: async (userId, session) => {
      checkSession(session);
      if (!state.portfolio || state.portfolio.userId !== userId) return null;
      return { ...state.portfolio } as PortfolioDocument;
    },
    updateAvailableCash: async (userId, guard, deltaPaise, session) => {
      checkSession(session);
      const current = state.portfolio;
      if (
        options.forceCreditFailure ||
        !current ||
        current.userId !== userId ||
        !Number.isSafeInteger(current.availableCashPaise) ||
        current.availableCashPaise < guard.minimum ||
        current.availableCashPaise > guard.maximum
      ) return false;
      current.availableCashPaise += deltaPaise;
      return true;
    },
  });

  const position = createPositionPersistenceService({
    ensureIndexes: async () => {},
    findOne: async (identity, session) => {
      checkSession(session);
      const found = state.positions.get(positionKey(identity));
      return found ? { ...found } as PositionDocument : null;
    },
    findForUser: async (userId, session) => {
      checkSession(session);
      return [...state.positions.values()]
        .filter((candidate) => candidate.userId === userId)
        .map((candidate) => ({ ...candidate }) as PositionDocument);
    },
    findForUserReadOnly: async (userId) => [...state.positions.values()]
      .filter((candidate) => candidate.userId === userId)
      .map((candidate) => ({ ...candidate }) as PositionDocument),
    create: async (identity, next, session) => {
      checkSession(session);
      const row = { ...identity, ...next } as TestPosition;
      state.positions.set(positionKey(row), row);
    },
    compareAndSet: async (identity, expected, next, session) => {
      checkSession(session);
      const key = positionKey(identity);
      const current = state.positions.get(key);
      if (!current || current.quantity !== expected.quantity || current.costBasisPaise !== expected.costBasisPaise) {
        return false;
      }
      if (expected.minimumQuantity !== undefined && current.quantity < expected.minimumQuantity) return false;
      state.positions.set(key, { ...current, ...next });
      if (options.failAt === "position_update") throw new Error("injected position update failure");
      return true;
    },
    deleteIfUnchanged: async (identity, expected, session) => {
      checkSession(session);
      const key = positionKey(identity);
      const current = state.positions.get(key);
      if (
        !current ||
        current.quantity !== expected.quantity ||
        current.costBasisPaise !== expected.costBasisPaise ||
        expected.minimumQuantity === undefined ||
        current.quantity < expected.minimumQuantity
      ) return false;
      state.positions.delete(key);
      return true;
    },
  });

  const lifecycle = {
    async prepare() {},
    async createPendingOrderInTransaction(input: {
      userId: unknown;
      request: unknown;
      claim: IdempotencyClaim;
    }, session: ClientSession): Promise<OrderLifecycleResult> {
      checkSession(session);
      const record = recordForClaim(input.claim);
      const validated = validateMarketOrderRequest(input.request);
      if (
        !record ||
        record.status !== "in_progress" ||
        !validated.success ||
        typeof input.userId !== "string" ||
        validated.request.side !== "SELL"
      ) return { kind: "claim_not_available" };
      const orderId = new Types.ObjectId().toString();
      state.orders.push({
        orderId,
        idempotencyRecordId: input.claim.recordId,
        userId: input.userId,
        exchange: validated.request.exchange,
        symbol: validated.request.symbol,
        side: "SELL",
        quantity: validated.request.quantity,
        filledQuantity: 0,
        status: "PENDING",
      });
      if (options.failAt === "order_create") throw new Error("injected order write failure");
      return { kind: "created", orderId, status: "PENDING" };
    },
    async rejectClaimedOrderInTransaction(input: {
      userId: unknown;
      request: unknown;
      claim: IdempotencyClaim;
      rejectionCode: unknown;
    }, session: ClientSession): Promise<OrderLifecycleResult> {
      const created = await this.createPendingOrderInTransaction({
        userId: input.userId,
        request: input.request,
        claim: input.claim,
      }, session);
      if (created.kind !== "created") return created;
      return this.rejectPendingOrderInTransaction({
        userId: input.userId,
        orderId: created.orderId,
        rejectionCode: input.rejectionCode,
      }, session);
    },
    async rejectPendingOrderInTransaction(input: {
      userId: unknown;
      orderId: unknown;
      rejectionCode: unknown;
    }, session: ClientSession): Promise<OrderLifecycleResult> {
      checkSession(session);
      const order = state.orders.find((candidate) => candidate.orderId === input.orderId);
      const record = order ? [...records.values()].find((candidate) => candidate.claim.recordId === order.idempotencyRecordId) : undefined;
      if (
        !order ||
        order.userId !== input.userId ||
        order.status !== "PENDING" ||
        !record ||
        record.status !== "in_progress" ||
        typeof input.rejectionCode !== "string"
      ) return { kind: "order_not_pending" };
      order.status = "REJECTED";
      order.rejectionCode = input.rejectionCode;
      record.status = "rejected";
      record.rejectionCode = input.rejectionCode;
      return { kind: "rejected", orderId: order.orderId, rejectionCode: input.rejectionCode };
    },
    async fillPendingOrderInTransaction(input: {
      userId: unknown;
      orderId: unknown;
      eligibility: unknown;
    }, session: ClientSession): Promise<OrderLifecycleExecutionResult> {
      checkSession(session);
      const verified = getRevalidatedEligibility(input.eligibility, options.transactionNow ?? NOW);
      const order = state.orders.find((candidate) => candidate.orderId === input.orderId);
      if (!verified) return { kind: "invalid_execution_evidence" };
      if (!order || order.userId !== input.userId || order.status !== "PENDING") return { kind: "order_not_pending" };
      const record = [...records.values()].find((candidate) => candidate.claim.recordId === order.idempotencyRecordId);
      if (!record || record.status !== "in_progress") return { kind: "claim_not_available" };
      const execution = {
        executionPricePaise: verified.quote.lastTradedPricePaise,
        currency: "INR" as const,
        providerId: verified.quote.providerId,
        providerAt: verified.quote.providerAt,
        quoteFetchedAt: verified.quote.fetchedAt,
        dataMode: "realtime" as const,
        executedAt: options.transactionNow ?? NOW,
      };
      order.status = "FILLED";
      order.filledQuantity = order.quantity;
      const gross = calculateGrossExecutionValuePaise(order.quantity, execution.executionPricePaise);
      if (!gross.success) return { kind: "invalid_execution_evidence" };
      const tradeId = new Types.ObjectId().toString();
      state.trades.push({
        tradeId,
        orderId: order.orderId,
        userId: order.userId,
        exchange: order.exchange,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity,
        grossValuePaise: gross.grossValuePaise,
        ...execution,
      });
      if (options.failAt === "trade_create") throw new Error("injected Trade write failure");
      if (options.failAt === "idempotency_finalize") return { kind: "idempotency_finalize_failed" };
      record.status = "completed";
      record.resultReference = order.orderId;
      return {
        kind: "filled",
        orderId: order.orderId,
        tradeId,
        filledQuantity: order.quantity,
        execution,
      };
    },
  };


  const service = createSellExecutionService({
    async claimIdempotency(userId, key, orderRequest): Promise<IdempotencyClaimResult> {
      calls.claim += 1;
      const validated = validateMarketOrderRequest(orderRequest);
      if (!validated.success || typeof userId !== "string" || typeof key !== "string") {
        return { kind: "invalid_market_order_request" };
      }
      const fingerprint = createMarketOrderRequestFingerprint(userId, validated.request);
      const identity = `${userId}\0${key}`;
      const existing = records.get(identity);
      if (existing) {
        if (existing.claim.requestFingerprint !== fingerprint) {
          return { kind: "idempotency_conflict", source: "existing_record" };
        }
        if (existing.status === "in_progress") return { kind: "in_progress", source: "existing_record" };
        if (existing.status === "completed") {
          return {
            kind: "completed_result_replay",
            source: "existing_record",
            resultReference: existing.resultReference!,
          };
        }
        return {
          kind: "rejected_result_replay",
          source: "existing_record",
          rejectionCode: existing.rejectionCode!,
        };
      }
      const claim: IdempotencyClaim = {
        recordId: new Types.ObjectId().toString(),
        userId,
        idempotencyKey: key,
        requestFingerprint: fingerprint,
      };
      records.set(identity, { claim, status: "in_progress" });
      return { kind: "claimed", claim };
    },
    async evaluateEligibility(currentRequest) {
      calls.eligibility += 1;
      if (state.inTransaction) throw new Error("Quote retrieval must happen outside the transaction.");
      if (options.eligibilityReason) {
        return { eligible: false, reason: options.eligibilityReason };
      }
      activeEligibilityService = createMarketOrderEligibilityService({
        fetchQuote: async (instrument) => ({
          exchange: instrument.exchange,
          symbol: instrument.symbol,
          currency: "INR",
          providerId: "test-provider",
          providerAt: new Date(NOW.getTime() - 1_000),
          fetchedAt: new Date(NOW),
          dataMode: options.quoteMode ?? "realtime",
          freshness: "fresh",
          lastTradedPricePaise: PRICE_PAISE,
          openPaise: PRICE_PAISE,
          highPaise: PRICE_PAISE,
          lowPaise: PRICE_PAISE,
          previousClosePaise: PRICE_PAISE,
          volume: { value: 100, unit: "SHARES" },
        }),
      }, {
        clock: () => new Date(NOW),
        calendar: {
          resolveSession: (exchange) => {
            calls.calendar += 1;
            timeline.push("calendar");
            if (calls.calendar > 2 && options.sessionAtRevalidation === "unknown") return { status: "unknown" };
            if (calls.calendar > 2 && options.sessionAtRevalidation === "unavailable") {
              throw new Error("calendar unavailable");
            }
            const regular = calendar().resolveSession(exchange);
            return calls.calendar > 2 && options.sessionAtRevalidation === "closed"
              ? { ...regular, currentSession: "closed" }
              : regular;
          },
        },
      });
      return activeEligibilityService.evaluate(currentRequest);
    },
    async revalidateSession(eligibility) {
      calls.sessionRevalidation += 1;
      if (state.inTransaction) throw new Error("Calendar revalidation must precede the transaction.");
      if (!activeEligibilityService) return { eligible: false, reason: "session_unknown" };
      return activeEligibilityService.revalidateSession(eligibility);
    },
    async finalizeRejectedClaim(claim, rejectionCode): Promise<IdempotencyFinalizationResult> {
      const record = recordForClaim(claim);
      if (!record || record.status !== "in_progress") return { kind: "state_conflict" };
      record.status = "rejected";
      record.rejectionCode = rejectionCode;
      return { kind: "finalized" };
    },
    async withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
      if (options.transactionError) throw options.transactionError;
      const prior = transactionTail;
      let release!: () => void;
      transactionTail = new Promise<void>((resolve) => { release = resolve; });
      await prior;
      calls.transaction += 1;
      timeline.push("transaction");
      const snapshot = {
        portfolio: state.portfolio ? { ...state.portfolio } : null,
        positions: new Map([...state.positions.entries()].map(([key, row]) => [key, { ...row }])),
        orders: state.orders.map((order) => ({ ...order })),
        trades: state.trades.map((trade) => ({ ...trade })),
        records: new Map([...records.entries()].map(([key, value]) => [key, {
          ...value,
          claim: { ...value.claim },
        }])),
      };
      state.inTransaction = true;
      let callbackCompleted = false;
      try {
        const result = await work(SESSION);
        callbackCompleted = true;
        if (options.unknownCommit) throw new MongoTransactionError("transaction_commit_unknown");
        return result;
      } catch (error) {
        if (!options.unknownCommit || !callbackCompleted) {
          state.portfolio = snapshot.portfolio;
          state.positions = snapshot.positions;
          state.orders = snapshot.orders;
          state.trades = snapshot.trades;
          records.clear();
          for (const [key, value] of snapshot.records) records.set(key, value);
        }
        throw error;
      } finally {
        state.inTransaction = false;
        release();
      }
    },
    async expirePendingOrdersInTransaction(userId: string, session: ClientSession) {
      checkSession(session);
      if (userId !== USER_ID) throw new Error("Expiry must be scoped to the authenticated user.");
      calls.expiryProcessing += 1;
      const expired = options.expiredReservedShares ?? 0;
      if (expired > 0) {
        const position = state.positions.get(`${USER_ID}|NSE|RELIANCE`);
        if (!position || (position.reservedQuantity ?? 0) < expired) throw new Error("Expired share reservation is invalid.");
        position.reservedQuantity = (position.reservedQuantity ?? 0) - expired;
      }
    },
    fillPendingOrderInTransaction: (input, session) =>
      lifecycle.fillPendingOrderInTransaction(input, session),
    lifecycle,
    portfolio,
    position,
    now: () => new Date(options.transactionNow ?? NOW),
  });

  return { service, state, records, calls, timeline, operationSessions };
}


async function execute(
  fixture: ReturnType<typeof createFixture>,
  orderRequest: unknown = request(),
  idempotencyKey: unknown = IDEMPOTENCY_KEY,
  authenticatedUserId: unknown = USER_ID,
) {
  return fixture.service.execute({ authenticatedUserId, idempotencyKey, request: orderRequest });
}

function findPosition(
  fixture: ReturnType<typeof createFixture>,
  exchange: "NSE" | "BSE" = "NSE",
  userId = USER_ID,
) {
  return fixture.state.positions.get(`${userId}|${exchange}|RELIANCE`) ?? null;
}

function fixtureWithPosition(options: FixtureOptions = {}) {
  return createFixture({
    position: { exchange: "NSE", quantity: 10, costBasisPaise: 100_000 },
    ...options,
  });
}

test("SELL fully executes an NSE market order using eligible LTP and the same session", async () => {
  const fixture = fixtureWithPosition();
  const result = await execute(fixture);
  assert.equal(result.kind, "filled");
  if (result.kind !== "filled") return;
  assert.equal(result.side, "SELL");
  assert.equal(result.exchange, "NSE");
  assert.equal(result.quantity, 3);
  assert.equal(result.executionPricePaise, PRICE_PAISE);
  assert.equal(result.grossValuePaise, PRICE_PAISE * 3);
  assert.equal(result.currency, "INR");
  assert.equal(result.providerId, "test-provider");
  assert.equal(result.providerAt.getTime(), NOW.getTime() - 1_000);
  assert.equal(result.quoteFetchedAt.getTime(), NOW.getTime());
  assert.equal(result.dataMode, "realtime");
  assert.equal(result.availableCashPaise, INITIAL_CASH_PAISE + PRICE_PAISE * 3);
  assert.deepEqual(result.position, { quantity: 7, costBasisPaise: 70_000 });
  assert.equal(fixture.state.portfolio?.availableCashPaise, result.availableCashPaise);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.orders[0]?.status, "FILLED");
  assert.equal(fixture.state.orders[0]?.filledQuantity, 3);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.state.trades[0]?.side, "SELL");
  assert.equal(fixture.state.trades[0]?.grossValuePaise, result.grossValuePaise);
  assert.equal([...fixture.records.values()][0]?.status, "completed");
  assert.equal(fixture.calls.calendar, 3);
  assert.equal(fixture.calls.sessionRevalidation, 1);
  assert.deepEqual(fixture.timeline.slice(-2), ["calendar", "transaction"]);
  assert.ok(fixture.operationSessions.length > 0);
  assert.ok(fixture.operationSessions.every((session) => session === SESSION));
});

test("SELL preserves BSE identity and treats BSE holdings separately from NSE", async () => {
  const fixture = fixtureWithPosition();
  fixture.state.positions.set(`${USER_ID}|BSE|RELIANCE`, {
    userId: USER_ID, exchange: "BSE", symbol: "RELIANCE", quantity: 4, costBasisPaise: 80_000,
  });
  const result = await execute(fixture, request("BSE", 2), "sell-bse-key-0001");
  assert.equal(result.kind, "filled");
  if (result.kind !== "filled") return;
  assert.equal(result.exchange, "BSE");
  assert.deepEqual(result.position, { quantity: 2, costBasisPaise: 40_000 });
  assert.equal(findPosition(fixture, "NSE")?.quantity, 10);
  assert.equal(fixture.state.trades[0]?.exchange, "BSE");
});

test("SELL handles exact full exit and removes the position", async () => {
  const fixture = fixtureWithPosition();
  const result = await execute(fixture, request("NSE", 10));
  assert.equal(result.kind, "filled");
  if (result.kind !== "filled") return;
  assert.equal(result.position, null);
  assert.equal(findPosition(fixture), null);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.state.orders[0]?.filledQuantity, 10);
});

test("expired reserved shares are released in the SELL transaction before the availability check", async () => {
  const fixture = createFixture({
    position: { exchange: "NSE", quantity: 5, reservedQuantity: 5, costBasisPaise: 50_000 },
    expiredReservedShares: 5,
  });
  const result = await execute(fixture, request("NSE", 5));

  assert.equal(result.kind, "filled", JSON.stringify(result));
  assert.equal(fixture.calls.expiryProcessing, 1);
  assert.equal(findPosition(fixture), null);
  assert.equal(fixture.state.trades.length, 1);
  assert.ok(fixture.operationSessions.every((session) => session === SESSION));
});

test("SELL uses the existing exact proportional cost-basis calculation on partial exits", async () => {
  const fixture = createFixture({
    position: { exchange: "NSE", quantity: 3, costBasisPaise: 10 },
  });
  const result = await execute(fixture, request("NSE", 1));
  assert.equal(result.kind, "filled");
  assert.deepEqual(findPosition(fixture), {
    userId: USER_ID,
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 2,
    reservedQuantity: 0,
    costBasisPaise: 7,
  });
});

test("SELL rejects insufficient quantity and missing or differently owned positions without mutations", async () => {
  const insufficient = fixtureWithPosition();
  const insufficientResult = await execute(insufficient, request("NSE", 11));
  assert.equal(insufficientResult.kind, "rejected");
  if (insufficientResult.kind === "rejected") assert.equal(insufficientResult.rejectionCode, "insufficient_position_quantity");
  assert.equal(findPosition(insufficient)?.quantity, 10);
  assert.equal(insufficient.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
  assert.equal(insufficient.state.trades.length, 0);
  assert.equal(insufficient.state.orders[0]?.status, "REJECTED");

  const ownedByOther = createFixture({
    position: { userId: OTHER_USER_ID, exchange: "NSE", quantity: 10, costBasisPaise: 100_000 },
  });
  const ownershipResult = await execute(ownedByOther);
  assert.equal(ownershipResult.kind, "rejected");
  if (ownershipResult.kind === "rejected") assert.equal(ownershipResult.rejectionCode, "position_unavailable");
  assert.equal(findPosition(ownedByOther, "NSE", OTHER_USER_ID)?.quantity, 10);
  assert.equal(ownedByOther.state.trades.length, 0);
});

test("SELL rejects an exchange/instrument mismatch without touching another exchange position", async () => {
  const fixture = fixtureWithPosition();
  const result = await execute(fixture, request("BSE", 2));
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.equal(result.rejectionCode, "position_unavailable");
  assert.equal(findPosition(fixture, "NSE")?.quantity, 10);
  assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
  assert.equal(fixture.state.trades.length, 0);
});

test("SELL validates request quantity and rejects BUY requests at its service boundary", async () => {
  const fixture = fixtureWithPosition();
  assert.deepEqual(await execute(fixture, { ...request(), quantity: 0 }), { kind: "invalid_request" });
  assert.deepEqual(await execute(fixture, request("NSE", 1, "BUY"), "sell-wrong-side-0001"), { kind: "unsupported_side" });
  assert.equal(fixture.calls.claim, 0);
  assert.equal(fixture.state.orders.length, 0);
});

test("SELL rejects stale, delayed, unverified, closed, and unknown-session eligibility before financial writes", async (t) => {
  const cases: Array<{ name: string; reason: MarketOrderEligibilityReason }> = [
    { name: "stale quote", reason: "quote_stale" },
    { name: "delayed quote", reason: "unsupported_data_mode" },
    { name: "unverified provider", reason: "provider_entitlement_unverified" },
    { name: "closed session", reason: "market_closed" },
    { name: "unknown session", reason: "session_unknown" },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const fixture = fixtureWithPosition({ eligibilityReason: item.reason });
      const result = await execute(fixture);
      assert.equal(result.kind, "rejected");
      if (result.kind === "rejected") {
        assert.equal(result.rejectionCode, item.reason);
        assert.equal(result.eligibilityReason, item.reason);
      }
      assert.equal(findPosition(fixture)?.quantity, 10);
      assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
      assert.equal(fixture.state.trades.length, 0);
      assert.equal(fixture.state.orders[0]?.status, "REJECTED");
      if (item.name === "stale quote") {
        const replay = await execute(fixture);
        assert.equal(replay.kind, "rejected");
        if (replay.kind === "rejected") assert.equal(replay.idempotencyOutcome, "rejected_replay");
        assert.equal(fixture.calls.eligibility, 1);
        assert.equal(fixture.state.orders.length, 1);
      }
    });
  }
});

test("SELL rejects delayed quotes produced by Task 10C and overflows before persistence", async () => {
  const delayed = fixtureWithPosition({ quoteMode: "delayed" });
  const delayedResult = await execute(delayed);
  assert.equal(delayedResult.kind, "rejected");
  if (delayedResult.kind === "rejected") assert.equal(delayedResult.rejectionCode, "unsupported_data_mode");
  assert.equal(delayed.state.trades.length, 0);

  const overflow = fixtureWithPosition();
  const overflowResult = await execute(overflow, request("NSE", Number.MAX_SAFE_INTEGER));
  assert.equal(overflowResult.kind, "rejected");
  if (overflowResult.kind === "rejected") assert.equal(overflowResult.rejectionCode, "invalid_execution_arithmetic");
  assert.equal(overflow.state.orders[0]?.status, "REJECTED");
  assert.equal(findPosition(overflow)?.quantity, 10);
  assert.equal(overflow.state.trades.length, 0);
});

test("SELL rejects missing or mismatched portfolios without creating or re-crediting funding", async () => {
  for (const options of [{ noPortfolio: true }, { invalidPortfolio: true }] as const) {
    const fixture = fixtureWithPosition(options);
    const result = await execute(fixture);
    assert.equal(result.kind, "rejected");
    if (result.kind === "rejected") assert.equal(result.rejectionCode, "portfolio_unavailable");
    assert.equal(fixture.state.portfolio?.availableCashPaise, options.noPortfolio ? undefined : INITIAL_CASH_PAISE);
    assert.equal(findPosition(fixture)?.quantity, 10);
    assert.equal(fixture.state.trades.length, 0);
  }
});

test("SELL rejects proceeds overflow without committing position or cash changes", async () => {
  const fixture = fixtureWithPosition({ cashPaise: Number.MAX_SAFE_INTEGER });
  const result = await execute(fixture, request("NSE", 1));
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.equal(result.rejectionCode, "sale_proceeds_overflow");
  assert.equal(findPosition(fixture)?.quantity, 10);
  assert.equal(fixture.state.portfolio?.availableCashPaise, Number.MAX_SAFE_INTEGER);
  assert.equal(fixture.state.trades.length, 0);
});

test("SELL replay and altered-key reuse never repeat cash or position mutations", async () => {
  const fixture = fixtureWithPosition();
  const first = await execute(fixture);
  assert.equal(first.kind, "filled");
  const positionAfterFirst = findPosition(fixture);
  const cashAfterFirst = fixture.state.portfolio?.availableCashPaise;
  const replay = await execute(fixture);
  assert.equal(replay.kind, "replayed");
  assert.deepEqual(findPosition(fixture), positionAfterFirst);
  assert.equal(fixture.state.portfolio?.availableCashPaise, cashAfterFirst);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.calls.eligibility, 1);

  const conflict = await execute(fixture, request("NSE", 2));
  assert.deepEqual(conflict, { kind: "idempotency_conflict" });
  assert.deepEqual(findPosition(fixture), positionAfterFirst);
  assert.equal(fixture.state.portfolio?.availableCashPaise, cashAfterFirst);
});

test("concurrent same-key SELL submissions allow one claimant and never execute twice", async () => {
  const fixture = fixtureWithPosition();
  const results = await Promise.all([execute(fixture), execute(fixture)]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["filled", "in_progress"]);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE + PRICE_PAISE * 3);
  assert.equal(findPosition(fixture)?.quantity, 7);
});

test("SELL reports an abandoned in-progress reservation and leaves it blocked", async () => {
  const fixture = fixtureWithPosition();
  const claim = {
    recordId: new Types.ObjectId().toString(),
    userId: USER_ID,
    idempotencyKey: IDEMPOTENCY_KEY,
    requestFingerprint: createMarketOrderRequestFingerprint(USER_ID, request()),
  };
  fixture.records.set(`${USER_ID}\0${IDEMPOTENCY_KEY}`, { claim, status: "in_progress" });
  const result = await execute(fixture);
  assert.deepEqual(result, { kind: "in_progress" });
  assert.equal(fixture.calls.eligibility, 0);
  assert.equal(fixture.state.orders.length, 0);
  assert.equal(fixture.state.trades.length, 0);
});

test("SELL aborts and records a safe rejection if the conditional proceeds credit cannot apply", async () => {
  const fixture = fixtureWithPosition({ forceCreditFailure: true });
  const result = await execute(fixture);
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.equal(result.rejectionCode, "sale_proceeds_unavailable");
  assert.equal(findPosition(fixture)?.quantity, 10);
  assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.orders[0]?.status, "REJECTED");
  assert.equal([...fixture.records.values()][0]?.status, "rejected");
  assert.equal(fixture.calls.transaction, 2);
});

test("SELL concurrent different-key attempts cannot oversell the same position", async () => {
  const fixture = createFixture({
    position: { exchange: "NSE", quantity: 5, costBasisPaise: 50_000 },
  });
  const results = await Promise.all([
    execute(fixture, request("NSE", 4), "sell-concurrent-key-0001"),
    execute(fixture, request("NSE", 4), "sell-concurrent-key-0002"),
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["filled", "rejected"]);
  assert.equal(findPosition(fixture)?.quantity, 1);
  assert.ok((findPosition(fixture)?.quantity ?? 0) >= 0);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.state.orders.filter((order) => order.status === "FILLED").length, 1);
});

test("SELL persistence failures roll back every financial and lifecycle write", async (t) => {
  const cases: Array<{ failAt: FixtureOptions["failAt"]; expected: string }> = [
    { failAt: "order_create", expected: "persistence_failure" },
    { failAt: "position_update", expected: "persistence_failure" },
    { failAt: "trade_create", expected: "persistence_failure" },
    { failAt: "idempotency_finalize", expected: "persistence_failure" },
  ];
  for (const item of cases) {
    await t.test(item.failAt!, async () => {
      const fixture = fixtureWithPosition({ failAt: item.failAt });
      const result = await execute(fixture);
      assert.equal(result.kind, item.expected);
      assert.equal(findPosition(fixture)?.quantity, 10);
      assert.equal(findPosition(fixture)?.costBasisPaise, 100_000);
      assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
      assert.equal(fixture.state.orders.length, 0);
      assert.equal(fixture.state.trades.length, 0);
      assert.equal([...fixture.records.values()][0]?.status, "in_progress");
      if (item.failAt === "order_create") {
        assert.deepEqual(await execute(fixture), { kind: "in_progress" });
        assert.equal(fixture.state.orders.length, 0);
        assert.equal(fixture.state.trades.length, 0);
      }
    });
  }
});

test("SELL keeps expired quote evidence and unknown commit outcomes from claiming a known fill", async () => {
  const expired = fixtureWithPosition({ transactionNow: new Date(NOW.getTime() + 6_000) });
  const expiredResult = await execute(expired);
  assert.equal(expiredResult.kind, "rejected");
  if (expiredResult.kind === "rejected") assert.equal(expiredResult.rejectionCode, "execution_evidence_invalidated");
  assert.equal(findPosition(expired)?.quantity, 10);
  assert.equal(expired.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);

  const unknown = fixtureWithPosition({ unknownCommit: true });
  const unknownResult = await execute(unknown);
  assert.deepEqual(unknownResult, { kind: "transaction_commit_unknown" });
  assert.equal(findPosition(unknown)?.quantity, 7);
  assert.equal(unknown.state.trades.length, 1);
  assert.equal(unknown.state.orders[0]?.status, "FILLED");
  const replay = await execute(unknown);
  assert.equal(replay.kind, "replayed");
  assert.equal(unknown.state.trades.length, 1);
  assert.equal(unknown.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE + PRICE_PAISE * 3);
});

test("SELL fails closed when transactions are unavailable and does not fall back to sequential writes", async () => {
  const fixture = fixtureWithPosition({ transactionError: new MongoTransactionError("transaction_unsupported") });
  const result = await execute(fixture);
  assert.deepEqual(result, { kind: "transaction_unsupported" });
  assert.equal(findPosition(fixture)?.quantity, 10);
  assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
  assert.equal(fixture.state.orders.length, 0);
  assert.equal(fixture.state.trades.length, 0);
});

test("SELL resolves the calendar again after preparation and before the retryable transaction", async () => {
  const fixture = fixtureWithPosition({ sessionAtRevalidation: "closed" });
  const result = await execute(fixture);

  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") {
    assert.equal(result.eligibilityReason, "market_closed");
    assert.equal(result.rejectionCode, "market_closed");
  }
  assert.equal(fixture.calls.calendar, 3);
  assert.equal(fixture.calls.sessionRevalidation, 1);
  assert.deepEqual(fixture.timeline.slice(-2), ["calendar", "transaction"]);
  assert.equal(findPosition(fixture)?.quantity, 10);
  assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(fixture.state.orders[0]?.status, "REJECTED");
});

test("SELL rejects unknown and unavailable fresh calendar resolutions", async () => {
  for (const sessionAtRevalidation of ["unknown", "unavailable"] as const) {
    const fixture = fixtureWithPosition({ sessionAtRevalidation });
    const result = await execute(fixture);
    assert.equal(result.kind, "rejected", sessionAtRevalidation);
    if (result.kind === "rejected") assert.equal(result.eligibilityReason, "session_unknown");
    assert.equal(fixture.calls.calendar, 3, sessionAtRevalidation);
    assert.equal(findPosition(fixture)?.quantity, 10, sessionAtRevalidation);
    assert.equal(fixture.state.trades.length, 0, sessionAtRevalidation);
  }
});

test("SELL terminally records a definitive calendar rejection when transaction support is disabled", async () => {
  const fixture = fixtureWithPosition({
    sessionAtRevalidation: "closed",
    transactionError: new MongoTransactionError("transaction_unsupported"),
  });
  const result = await execute(fixture);

  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.equal(result.rejectionCode, "market_closed");
  assert.equal(fixture.state.orders.length, 0);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(findPosition(fixture)?.quantity, 10);
  assert.equal(fixture.state.portfolio?.availableCashPaise, INITIAL_CASH_PAISE);
  assert.equal([...fixture.records.values()][0]?.status, "rejected");
  assert.equal((await execute(fixture)).kind, "rejected");
  assert.equal(fixture.calls.eligibility, 1);
  assert.equal(fixture.calls.sessionRevalidation, 1);
});

test("SELL uses exact integer-paise gross arithmetic and no unsafe floating conversion", () => {
  assert.deepEqual(calculateGrossExecutionValuePaise(3, PRICE_PAISE), {
    success: true,
    grossValuePaise: PRICE_PAISE * 3,
  });
  assert.deepEqual(calculateGrossExecutionValuePaise(Number.MAX_SAFE_INTEGER, PRICE_PAISE), {
    success: false,
    error: "gross_value_overflow",
  });
});

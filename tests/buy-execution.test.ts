import assert from "node:assert/strict";
import test from "node:test";
import { Types, type ClientSession } from "mongoose";
import { calculateBuyCostBasis } from "../server/src/domain/cost-basis-rules.ts";
import { createMarketOrderRequestFingerprint } from "../server/src/domain/order-idempotency.ts";
import { validateMarketOrderRequest } from "../server/src/domain/market-order-request.ts";
import { INDIAN_EXCHANGE_TIME_ZONE, type ExchangeSessionCalendar } from "../server/src/domain/exchange-session.ts";
import type { PortfolioDocument } from "../server/src/models/portfolio.model.ts";
import { createBuyExecutionService } from "../server/src/services/buy-execution.service.ts";
import {
  createMarketOrderEligibilityService,
  getRevalidatedMarketOrderEligibilityResult,
  type MarketOrderEligibilityReason,
  type MarketOrderEligibilityResult,
} from "../server/src/services/market-order-eligibility.service.ts";
import type {
  IdempotencyClaim,
  IdempotencyClaimResult,
  IdempotencyFinalizationResult,
} from "../server/src/services/order-idempotency.service.ts";
import { MongoTransactionError } from "../server/src/services/mongo-transaction.service.ts";
import type { OrderLifecycleExecutionResult, OrderLifecycleResult } from "../server/src/services/order-lifecycle.service.ts";
import type { PositionMutationResult } from "../server/src/services/position-persistence.service.ts";
import type { ValidatedMarketOrderRequest } from "../server/src/domain/trading.types.ts";

const USER_ID = "buy-test-user";
const IDEMPOTENCY_KEY = "buy-test-key-0001";
const NOW = new Date("2026-01-05T04:00:00.000Z");
const SESSION = { inTransaction: () => true } as unknown as ClientSession;
const STARTING_CASH_PAISE = 100_000_000;
const PRICE_PAISE = 25_025;

type TestOrder = {
  orderId: string;
  userId: string;
  exchange: string;
  symbol: string;
  quantity: number;
  status: "PENDING" | "FILLED" | "REJECTED";
  filledQuantity: number;
  rejectionCode?: string;
  execution?: {
    executionPricePaise: number;
    currency: "INR";
    providerId: string;
    providerAt: Date;
    quoteFetchedAt: Date;
    dataMode: "realtime";
    executedAt: Date;
  };
};

type TestPosition = {
  userId: string;
  exchange: string;
  symbol: string;
  quantity: number;
  costBasisPaise: number;
};

type IdempotencyRecord = {
  claim: IdempotencyClaim;
  status: "in_progress" | "completed" | "rejected" | "uncertain";
  leaseExpiresAt: Date | null;
  resultReference?: string;
  rejectionCode?: string;
};

type FixtureOptions = {
  cashPaise?: number;
  expiredCashReservationPaise?: number;
  existingPosition?: { quantity: number; costBasisPaise: number };
  eligibilityReason?: MarketOrderEligibilityReason;
  forgedEligibility?: boolean;
  transactionNow?: Date;
  failAt?: "order_create" | "cash_debit" | "position_update" | "trade_create" | "idempotency_finalize";
  transactionError?: MongoTransactionError;
  unknownCommit?: boolean | "rollback";
  invalidPortfolio?: boolean;
  forceDebitRejection?: boolean;
  sessionAtRevalidation?: "closed" | "unknown" | "unavailable";
};

function request(
  exchange: "NSE" | "BSE" = "NSE",
  quantity = 5,
  side: "BUY" | "SELL" = "BUY",
): ValidatedMarketOrderRequest {
  const result = validateMarketOrderRequest({
    exchange,
    symbol: "reliance",
    side,
    orderType: "MARKET",
    quantity,
  });
  if (!result.success) throw new Error("BUY test request fixture must be valid.");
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

function createFixture(options: FixtureOptions = {}) {
  const state: {
    availableCashPaise: number;
    reservedCashPaise: number;
    position: TestPosition | null;
    orders: TestOrder[];
    trades: Array<Record<string, unknown>>;
    inTransaction: boolean;
    initialized: boolean;
  } = {
    availableCashPaise: options.cashPaise ?? STARTING_CASH_PAISE,
    reservedCashPaise: options.expiredCashReservationPaise ?? 0,
    position: options.existingPosition
      ? {
          userId: USER_ID,
          exchange: "NSE",
          symbol: "RELIANCE",
          ...options.existingPosition,
        }
      : null,
    orders: [],
    trades: [],
    inTransaction: false,
    initialized: false,
  };
  const records = new Map<string, IdempotencyRecord>();
  const operationSessions: ClientSession[] = [];
  const calls = {
    claim: 0,
    eligibility: 0,
    sessionRevalidation: 0,
    calendar: 0,
    initialize: 0,
    transaction: 0,
    expiryProcessing: 0,
  };
  const timeline: string[] = [];
  let activeEligibilityService: ReturnType<typeof createMarketOrderEligibilityService> | undefined;
  let latestClaim: IdempotencyClaim | undefined;
  let nextAttemptToken = 1;
  let transactionError = options.transactionError ?? null;
  let failAt = options.failAt;

  function recordForClaim(claim: IdempotencyClaim): IdempotencyRecord | undefined {
    return [...records.values()].find((record) => record.claim.recordId === claim.recordId);
  }

  function checkSession(session: ClientSession): void {
    operationSessions.push(session);
    if (session !== SESSION) throw new Error("BUY operation did not use the transaction session.");
  }

  async function evaluateEligibility(currentRequest: ValidatedMarketOrderRequest) {
    calls.eligibility += 1;
    if (state.inTransaction) throw new Error("Market data must be fetched before the transaction.");
    if (options.eligibilityReason) return { eligible: false as const, reason: options.eligibilityReason };
    if (options.forgedEligibility) {
      return {
        eligible: true,
        request: currentRequest,
        quote: {
          exchange: currentRequest.exchange,
          symbol: currentRequest.symbol,
          currency: "INR",
          lastTradedPricePaise: PRICE_PAISE,
          providerId: "forged-provider",
          providerAt: new Date(NOW.getTime() - 1_000),
          fetchedAt: new Date(NOW),
          dataMode: "realtime",
          freshness: "fresh",
        },
        session: {
          timeZone: INDIAN_EXCHANGE_TIME_ZONE,
          tradingDate: "2026-01-05",
          opensAt: new Date("2026-01-05T03:45:00.000Z"),
          closesAt: new Date("2026-01-05T10:00:00.000Z"),
        },
      } as unknown as MarketOrderEligibilityResult;
    }
    activeEligibilityService = createMarketOrderEligibilityService({
      fetchQuote: async (instrument) => ({
        exchange: instrument.exchange,
        symbol: instrument.symbol,
        currency: "INR",
        providerId: "test-provider",
        providerAt: new Date(NOW.getTime() - 1_000),
        fetchedAt: new Date(NOW),
        dataMode: "realtime",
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
  }

  const dependencies = {
    async claimIdempotency(userId, key, orderRequest): Promise<IdempotencyClaimResult> {
      calls.claim += 1;
      const requestValidation = validateMarketOrderRequest(orderRequest);
      if (!requestValidation.success || typeof userId !== "string" || typeof key !== "string") {
        return { kind: "invalid_market_order_request" };
      }
      const fingerprint = createMarketOrderRequestFingerprint(userId, requestValidation.request);
      const identity = `${userId}\0${key}`;
      const existing = records.get(identity);
      if (existing) {
        if (existing.claim.requestFingerprint !== fingerprint) {
          return { kind: "idempotency_conflict", source: "existing_record" };
        }
        if (existing.status === "uncertain") return { kind: "in_progress", source: "existing_record" };
        if (existing.status === "in_progress") {
          if (existing.leaseExpiresAt && existing.leaseExpiresAt.getTime() <= NOW.getTime()) {
            const attemptToken = (nextAttemptToken++).toString(16).padStart(32, "0");
            const claim = { ...existing.claim, attemptToken };
            existing.claim = claim;
            existing.leaseExpiresAt = new Date(NOW.getTime() + 60_000);
            latestClaim = claim;
            return { kind: "claimed", claim };
          }
          return { kind: "in_progress", source: "existing_record" };
        }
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
        attemptToken: (nextAttemptToken++).toString(16).padStart(32, "0"),
      };
      latestClaim = claim;
      records.set(identity, { claim, status: "in_progress", leaseExpiresAt: new Date(NOW.getTime() + 60_000) });
      return { kind: "claimed", claim };
    },
    evaluateEligibility,
    async revalidateSession(eligibility) {
      calls.sessionRevalidation += 1;
      if (state.inTransaction) throw new Error("Calendar revalidation must precede the transaction.");
      if (!activeEligibilityService) return { eligible: false, reason: "session_unknown" };
      return activeEligibilityService.revalidateSession(eligibility);
    },
    async finalizeRejectedClaim(claim, rejectionCode): Promise<IdempotencyFinalizationResult> {
      const record = recordForClaim(claim);
      if (!record || record.status !== "in_progress" || record.claim.attemptToken !== claim.attemptToken) return { kind: "state_conflict" };
      record.status = "rejected";
      record.rejectionCode = rejectionCode;
      return { kind: "finalized" };
    },
    startClaimHeartbeat: () => () => undefined,
    async makeClaimRetryable(claim): Promise<IdempotencyFinalizationResult> {
      const record = recordForClaim(claim);
      if (!record || record.status !== "in_progress" || record.claim.attemptToken !== claim.attemptToken) {
        return { kind: "state_conflict" };
      }
      record.leaseExpiresAt = new Date(NOW);
      return { kind: "finalized" };
    },
    async markClaimUncertain(claim): Promise<IdempotencyFinalizationResult> {
      const record = recordForClaim(claim);
      if (!record || record.status !== "in_progress" || record.claim.attemptToken !== claim.attemptToken) {
        return { kind: "state_conflict" };
      }
      record.status = "uncertain";
      record.leaseExpiresAt = null;
      return { kind: "finalized" };
    },
    async withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
      calls.transaction += 1;
      timeline.push("transaction");
      if (transactionError) throw transactionError;
      const snapshot = {
        cash: state.availableCashPaise,
        reservedCash: state.reservedCashPaise,
        position: state.position ? { ...state.position } : null,
        orders: state.orders.map((order) => ({ ...order, execution: order.execution ? { ...order.execution } : undefined })),
        trades: state.trades.map((trade) => ({ ...trade })),
        records: new Map([...records.entries()].map(([key, record]) => [key, {
          claim: record.claim,
          status: record.status,
          leaseExpiresAt: record.leaseExpiresAt ? new Date(record.leaseExpiresAt) : null,
          resultReference: record.resultReference,
          rejectionCode: record.rejectionCode,
        }])),
      };
      state.inTransaction = true;
      try {
        const result = await work(SESSION);
        if (options.unknownCommit) throw new MongoTransactionError("transaction_commit_unknown");
        return result;
      } catch (error) {
        if (error instanceof MongoTransactionError && error.code === "transaction_commit_unknown" && options.unknownCommit === true) throw error;
        state.availableCashPaise = snapshot.cash;
        state.reservedCashPaise = snapshot.reservedCash;
        state.position = snapshot.position;
        state.orders = snapshot.orders;
        state.trades = snapshot.trades;
        records.clear();
        for (const [key, record] of snapshot.records) records.set(key, record);
        if (error instanceof MongoTransactionError && error.code === "transaction_commit_unknown") throw error;
        if (error instanceof MongoTransactionError) throw error;
        throw new MongoTransactionError("transaction_aborted");
      } finally {
        state.inTransaction = false;
      }
    },
    async initializePortfolio(userId) {
      calls.initialize += 1;
      if (!state.initialized) state.initialized = true;
      return {
        userId,
        currency: "INR",
        availableCashPaise: state.availableCashPaise,
        reservedCashPaise: state.reservedCashPaise,
      } as PortfolioDocument;
    },
    async expirePendingOrdersInTransaction(userId, session) {
      checkSession(session);
      if (userId !== USER_ID) throw new Error("Expiry must be scoped to the authenticated user.");
      calls.expiryProcessing += 1;
      const released = state.reservedCashPaise;
      state.availableCashPaise += released;
      state.reservedCashPaise = 0;
    },
    lifecycle: {
      async prepare() {},
      async createPendingOrderInTransaction(input, session): Promise<OrderLifecycleResult> {
        checkSession(session);
        if (!recordForClaim(input.claim) || recordForClaim(input.claim)?.status !== "in_progress") {
          return { kind: "claim_not_available" };
        }
        const validated = validateMarketOrderRequest(input.request);
        if (!validated.success || typeof input.userId !== "string") return { kind: "invalid_input" };
        const orderId = new Types.ObjectId().toString();
        state.orders.push({
          orderId,
          userId: input.userId,
          exchange: validated.request.exchange,
          symbol: validated.request.symbol,
          quantity: validated.request.quantity,
          status: "PENDING",
          filledQuantity: 0,
        });
        if (failAt === "order_create") throw new Error("injected order write failure");
        return { kind: "created", orderId, status: "PENDING" };
      },
      async rejectClaimedOrderInTransaction(input, session): Promise<OrderLifecycleResult> {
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
      async rejectPendingOrderInTransaction(input, session): Promise<OrderLifecycleResult> {
        checkSession(session);
        const order = state.orders.find((candidate) => candidate.orderId === input.orderId);
        if (!order || order.userId !== input.userId || order.status !== "PENDING") {
          return { kind: "order_not_pending" };
        }
        const record = [...records.values()].find((candidate) => candidate.claim.recordId === latestClaim?.recordId);
        if (!record || record.status !== "in_progress" || typeof input.rejectionCode !== "string") {
          return { kind: "claim_not_available" };
        }
        order.status = "REJECTED";
        order.rejectionCode = input.rejectionCode;
        record.status = "rejected";
        record.rejectionCode = input.rejectionCode;
        return { kind: "rejected", orderId: order.orderId, rejectionCode: input.rejectionCode };
      },
      async fillPendingOrderInTransaction(input, session): Promise<OrderLifecycleExecutionResult> {
        checkSession(session);
        const verified = getRevalidatedMarketOrderEligibilityResult(
          input.eligibility,
          options.transactionNow ?? NOW,
        );
        if (!verified) return { kind: "invalid_execution_evidence" };
        const order = state.orders.find((candidate) => candidate.orderId === input.orderId);
        if (!order || order.userId !== input.userId || order.status !== "PENDING") {
          return { kind: "order_not_pending" };
        }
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
        order.execution = execution;
        const tradeId = new Types.ObjectId().toString();
        state.trades.push({
          tradeId,
          orderId: order.orderId,
          userId: order.userId,
          exchange: order.exchange,
          symbol: order.symbol,
          quantity: order.quantity,
          executionPricePaise: execution.executionPricePaise,
          grossValuePaise: execution.executionPricePaise * order.quantity,
          ...execution,
        });
        if (failAt === "trade_create") throw new Error("injected Trade write failure");
        const record = recordForClaim(latestClaim!);
        if (!record || record.status !== "in_progress") return { kind: "claim_not_available" };
        if (failAt === "idempotency_finalize") return { kind: "idempotency_finalize_failed" };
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
    },
    portfolio: {
      async prepare() {},
      async findForUser(userId, session) {
        checkSession(session);
        if (options.invalidPortfolio) {
          return {
            userId: "another-user",
            currency: "INR",
            availableCashPaise: state.availableCashPaise,
            reservedCashPaise: state.reservedCashPaise,
          } as PortfolioDocument;
        }
        return {
          userId,
          currency: "INR",
          availableCashPaise: state.availableCashPaise,
          reservedCashPaise: state.reservedCashPaise,
        } as PortfolioDocument;
      },
      async debitAvailableCash(_userId, amountPaise, session) {
        checkSession(session);
        if (options.forceDebitRejection) return { kind: "insufficient_or_missing_portfolio" as const };
        if (state.availableCashPaise < amountPaise) {
          return { kind: "insufficient_or_missing_portfolio" as const };
        }
        state.availableCashPaise -= amountPaise;
        if (failAt === "cash_debit") throw new Error("injected cash debit failure");
        return { kind: "updated" as const };
      },
    },
    position: {
      async prepare() {},
      async addPositionForPurchase(input, session): Promise<PositionMutationResult> {
        checkSession(session);
        const current = state.position &&
            state.position.userId === input.userId &&
            state.position.exchange === input.exchange &&
            state.position.symbol === input.symbol
          ? state.position
          : null;
        const calculation = calculateBuyCostBasis({
          existingPosition: current,
          boughtQuantity: input.quantity,
          executionPricePaise: input.executionPricePaise,
        });
        if (!calculation.success) return { kind: "invalid_position_state" };
        const position: TestPosition = {
          userId: String(input.userId),
          exchange: String(input.exchange),
          symbol: String(input.symbol),
          quantity: calculation.newQuantity,
          costBasisPaise: calculation.newCostBasisPaise,
        };
        state.position = position;
        if (failAt === "position_update") throw new Error("injected position write failure");
        return {
          kind: current ? "updated" : "created",
          position: { quantity: position.quantity, costBasisPaise: position.costBasisPaise },
        };
      },
    },
    now: () => options.transactionNow ?? NOW,
  };
  const service = createBuyExecutionService({
    ...dependencies,
    fillPendingOrderInTransaction: (input, session) =>
      dependencies.lifecycle.fillPendingOrderInTransaction(input, session),
  });

  return {
    service,
    state,
    records,
    calls,
    timeline,
    operationSessions,
    get latestClaim() { return latestClaim; },
    setFailAt(value: FixtureOptions["failAt"] | undefined) { failAt = value; },
  };
}

async function execute(
  fixture: ReturnType<typeof createFixture>,
  orderRequest = request(),
  key = IDEMPOTENCY_KEY,
) {
  return fixture.service.execute({
    authenticatedUserId: USER_ID,
    idempotencyKey: key,
    request: orderRequest,
  });
}

test("BUY fills NSE and BSE requests at the eligible LTP and coordinates all records", async () => {
  for (const exchange of ["NSE", "BSE"] as const) {
    const fixture = createFixture();
    const result = await execute(fixture, request(exchange));
    assert.equal(result.kind, "filled");
    if (result.kind !== "filled") continue;
    assert.equal(result.exchange, exchange);
    assert.equal(result.side, "BUY");
    assert.equal(result.status, "FILLED");
    assert.equal(result.quantity, 5);
    assert.equal(result.executionPricePaise, PRICE_PAISE);
    assert.equal(result.grossValuePaise, PRICE_PAISE * 5);
    assert.equal(result.availableCashPaise, STARTING_CASH_PAISE - PRICE_PAISE * 5);
    assert.equal(result.position.quantity, 5);
    assert.equal(result.position.costBasisPaise, PRICE_PAISE * 5);
    assert.deepEqual(result.position.averageCostPerShare, {
      numeratorPaise: PRICE_PAISE * 5,
      denominatorShares: 5,
    });
    assert.equal(result.currency, "INR");
    assert.equal(result.providerId, "test-provider");
    assert.equal(result.dataMode, "realtime");
    assert.equal(fixture.state.orders.length, 1);
    assert.equal(fixture.state.trades.length, 1);
    assert.equal(fixture.state.orders[0]?.filledQuantity, 5);
    assert.equal(fixture.state.trades[0]?.executionPricePaise, PRICE_PAISE);
    assert.equal(fixture.state.trades[0]?.grossValuePaise, PRICE_PAISE * 5);
    assert.equal(fixture.state.position?.exchange, exchange);
    assert.equal([...fixture.records.values()][0]?.status, "completed");
    assert.equal(fixture.calls.calendar, 3);
    assert.equal(fixture.calls.sessionRevalidation, 1);
    assert.deepEqual(fixture.timeline.slice(-2), ["calendar", "transaction"]);
    assert.ok(fixture.operationSessions.length > 0);
    assert.ok(fixture.operationSessions.every((session) => session === SESSION));
  }
});

test("BUY updates existing weighted-average cost basis with integer-paise rules", async () => {
  const fixture = createFixture({ existingPosition: { quantity: 5, costBasisPaise: 100_000 } });
  const result = await execute(fixture);
  assert.equal(result.kind, "filled");
  if (result.kind !== "filled") return;
  assert.deepEqual(result.position, {
    quantity: 10,
    costBasisPaise: 225_125,
    averageCostPerShare: { numeratorPaise: 225_125, denominatorShares: 10 },
  });
});

test("BUY accepts an exact cash balance and rejects insufficient buying power without partial writes", async () => {
  const exact = createFixture({ cashPaise: PRICE_PAISE * 5 });
  const exactResult = await execute(exact);
  assert.equal(exactResult.kind, "filled");
  assert.equal(exact.state.availableCashPaise, 0);

  const insufficient = createFixture({ cashPaise: PRICE_PAISE * 5 - 1 });
  const rejected = await execute(insufficient);
  assert.equal(rejected.kind, "rejected");
  if (rejected.kind !== "rejected") return;
  assert.equal(rejected.rejectionCode, "insufficient_virtual_cash");
  assert.equal(insufficient.state.availableCashPaise, PRICE_PAISE * 5 - 1);
  assert.equal(insufficient.state.position, null);
  assert.equal(insufficient.state.trades.length, 0);
  assert.equal(insufficient.state.orders[0]?.status, "REJECTED");
  assert.equal([...insufficient.records.values()][0]?.status, "rejected");
});

test("BUY treats the conditional debit as authoritative and rejects invalid portfolios", async () => {
  const racedDebit = createFixture({ forceDebitRejection: true });
  const debitResult = await execute(racedDebit);
  assert.equal(debitResult.kind, "rejected");
  if (debitResult.kind === "rejected") {
    assert.equal(debitResult.rejectionCode, "insufficient_virtual_cash");
  }
  assert.equal(racedDebit.state.availableCashPaise, STARTING_CASH_PAISE);
  assert.equal(racedDebit.state.position, null);
  assert.equal(racedDebit.state.trades.length, 0);

  const invalidPortfolio = createFixture({ invalidPortfolio: true });
  const portfolioResult = await execute(invalidPortfolio);
  assert.equal(portfolioResult.kind, "rejected");
  if (portfolioResult.kind === "rejected") {
    assert.equal(portfolioResult.rejectionCode, "portfolio_unavailable");
  }
  assert.equal(invalidPortfolio.state.availableCashPaise, STARTING_CASH_PAISE);
  assert.equal(invalidPortfolio.state.position, null);
  assert.equal(invalidPortfolio.state.trades.length, 0);
});

test("BUY rejects gross-value overflow before initializing a portfolio or writing financial records", async () => {
  const fixture = createFixture();
  const result = await execute(fixture, request("NSE", Number.MAX_SAFE_INTEGER));
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") {
    assert.equal(result.rejectionCode, "invalid_execution_arithmetic");
  }
  assert.equal(fixture.calls.initialize, 0);
  assert.equal(fixture.calls.transaction, 1);
  assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE);
  assert.equal(fixture.state.position, null);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(fixture.state.orders[0]?.status, "REJECTED");
});

test("BUY persists quote rejection and rejects evidence that expires before transaction execution", async () => {
  const stale = createFixture({ eligibilityReason: "quote_stale" });
  const staleResult = await execute(stale);
  assert.equal(staleResult.kind, "rejected");
  if (staleResult.kind === "rejected") {
    assert.equal(staleResult.rejectionCode, "quote_stale");
    assert.equal(staleResult.eligibilityReason, "quote_stale");
  }
  assert.equal(stale.state.trades.length, 0);
  assert.equal(stale.state.availableCashPaise, STARTING_CASH_PAISE);
  const staleReplay = await execute(stale);
  assert.equal(staleReplay.kind, "rejected");
  if (staleReplay.kind === "rejected") {
    assert.equal(staleReplay.replayed, true);
    assert.equal(staleReplay.idempotencyOutcome, "rejected_replay");
  }
  assert.equal(stale.calls.eligibility, 1);
  assert.equal(stale.calls.transaction, 1);

  const expired = createFixture({ transactionNow: new Date(NOW.getTime() + 6_000) });
  const expiredResult = await execute(expired);
  assert.equal(expiredResult.kind, "rejected");
  if (expiredResult.kind === "rejected") {
    assert.equal(expiredResult.rejectionCode, "execution_evidence_invalidated");
  }
  assert.equal(expired.state.orders[0]?.status, "REJECTED");
  assert.equal(expired.state.trades.length, 0);
  assert.equal(expired.state.position, null);
  assert.equal(expired.state.availableCashPaise, STARTING_CASH_PAISE);
});

test("BUY rejects structurally plausible eligibility data unless Task 10C verified it in-process", async () => {
  const fixture = createFixture({ forgedEligibility: true });
  const result = await execute(fixture);
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") {
    assert.equal(result.rejectionCode, "execution_evidence_invalidated");
  }
  assert.equal(fixture.state.orders[0]?.status, "REJECTED");
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE);
  assert.equal(fixture.state.position, null);
});

test("completed BUY replay does not refetch a quote or repeat financial writes", async () => {
  const fixture = createFixture();
  const first = await execute(fixture);
  assert.equal(first.kind, "filled");
  const cashAfterFirst = fixture.state.availableCashPaise;
  const second = await execute(fixture);
  assert.equal(second.kind, "replayed");
  if (second.kind === "replayed") {
    assert.equal(second.resultReference, fixture.state.orders[0]?.orderId);
    assert.equal(second.status, "FILLED");
  }
  assert.equal(fixture.calls.eligibility, 1);
  assert.equal(fixture.calls.transaction, 1);
  assert.equal(fixture.state.availableCashPaise, cashAfterFirst);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.state.position?.quantity, 5);
});

test("same-key conflicts and different keys have the existing scoped idempotency behavior", async () => {
  const fixture = createFixture();
  const first = await execute(fixture);
  assert.equal(first.kind, "filled");
  const conflict = await execute(fixture, request("NSE", 6));
  assert.deepEqual(conflict, { kind: "idempotency_conflict" });
  const independent = await execute(fixture, request(), "buy-test-key-0002");
  assert.equal(independent.kind, "filled");
  assert.equal(fixture.state.orders.length, 2);
  assert.equal(fixture.state.trades.length, 2);
  assert.equal(fixture.state.position?.quantity, 10);
});

test("known aborted BUY transaction releases its claim for one safe retry", async () => {
  const fixture = createFixture({ failAt: "position_update" });
  const failed = await execute(fixture);
  assert.equal(failed.kind, "transaction_aborted");
  assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE);
  assert.equal(fixture.state.position, null);
  assert.equal(fixture.state.orders.length, 0);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal([...fixture.records.values()][0]?.status, "in_progress");
  fixture.setFailAt(undefined);
  const retry = await execute(fixture);
  assert.equal(retry.kind, "filled");
  assert.equal(fixture.state.orders.length, 1);
});

test("expired reserved cash is released in the BUY transaction before the cash check", async () => {
  const fixture = createFixture({ cashPaise: 0, expiredCashReservationPaise: PRICE_PAISE * 5 });
  const result = await execute(fixture);

  assert.equal(result.kind, "filled");
  assert.equal(fixture.calls.expiryProcessing, 1);
  assert.equal(fixture.state.availableCashPaise, 0);
  assert.equal(fixture.state.reservedCashPaise, 0);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
});

test("all failed financial write stages roll back the transaction snapshot", async () => {
  for (const failAt of ["order_create", "cash_debit", "position_update", "trade_create", "idempotency_finalize"] as const) {
    const fixture = createFixture({ failAt });
    const result = await execute(fixture);
    assert.notEqual(result.kind, "filled", `failure at ${failAt} must not report a fill`);
    assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE, failAt);
    assert.equal(fixture.state.position, null, failAt);
    assert.equal(fixture.state.orders.length, 0, failAt);
    assert.equal(fixture.state.trades.length, 0, failAt);
    assert.equal([...fixture.records.values()][0]?.status, "in_progress", failAt);
  }
});

test("unknown commit outcome is never reported as a definite successful BUY", async () => {
  const fixture = createFixture({ unknownCommit: true });
  const result = await execute(fixture);
  assert.deepEqual(result, { kind: "transaction_commit_unknown" });
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal([...fixture.records.values()][0]?.status, "completed");
  const replay = await execute(fixture);
  assert.equal(replay.kind, "replayed");
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
});

test("unknown rollback outcome remains fail-closed and does not repeat BUY financial writes", async () => {
  const fixture = createFixture({ unknownCommit: "rollback" });
  const first = await execute(fixture);
  assert.deepEqual(first, { kind: "transaction_commit_unknown" });
  assert.equal([...fixture.records.values()][0]?.status, "uncertain");
  const retry = await execute(fixture);
  assert.deepEqual(retry, { kind: "in_progress" });
  assert.equal(fixture.calls.transaction, 1);
  assert.equal(fixture.state.orders.length, 0);
  assert.equal(fixture.state.trades.length, 0);
});

test("BUY rejects invalid request, SELL input, invalid key, and transaction unavailability", async () => {
  const fixture = createFixture();
  assert.deepEqual(await fixture.service.execute({
    authenticatedUserId: USER_ID,
    idempotencyKey: IDEMPOTENCY_KEY,
    request: { ...request(), grossValuePaise: 1 },
  }), { kind: "invalid_request" });
  assert.deepEqual(await execute(fixture, request("NSE", 5, "SELL")), { kind: "unsupported_side" });
  assert.deepEqual(await fixture.service.execute({
    authenticatedUserId: USER_ID,
    idempotencyKey: "!invalid!",
    request: request(),
  }), { kind: "invalid_idempotency_key" });
  assert.equal(fixture.calls.claim, 0);

  const unavailable = createFixture({ transactionError: new MongoTransactionError("transaction_unsupported") });
  assert.deepEqual(await execute(unavailable), { kind: "transaction_unsupported" });
  assert.equal(unavailable.state.orders.length, 0);
  assert.equal(unavailable.state.trades.length, 0);
  assert.equal(unavailable.state.availableCashPaise, STARTING_CASH_PAISE);
});

test("concurrent same-key claims allow only the persistent-claim winner to reach eligibility", async () => {
  const fixture = createFixture();
  const results = await Promise.all([execute(fixture), execute(fixture)]);
  assert.equal(results.filter((result) => result.kind === "filled").length, 1);
  assert.equal(results.filter((result) => result.kind === "in_progress").length, 1);
  assert.equal(fixture.state.orders.length, 1);
  assert.equal(fixture.state.trades.length, 1);
  assert.equal(fixture.state.position?.quantity, 5);
});

test("injected eligibility provider failure is persisted as a safe rejection", async () => {
  const fixture = createFixture({ eligibilityReason: "provider_error" });
  const result = await execute(fixture);
  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.equal(result.rejectionCode, "provider_error");
  assert.equal(fixture.state.orders[0]?.status, "REJECTED");
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE);
});

test("BUY resolves the calendar again after preparation and before the retryable transaction", async () => {
  const fixture = createFixture({ sessionAtRevalidation: "closed" });
  const result = await execute(fixture);

  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") {
    assert.equal(result.eligibilityReason, "market_closed");
    assert.equal(result.rejectionCode, "market_closed");
  }
  assert.equal(fixture.calls.calendar, 3);
  assert.equal(fixture.calls.sessionRevalidation, 1);
  assert.deepEqual(fixture.timeline.slice(-2), ["calendar", "transaction"]);
  assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE);
  assert.equal(fixture.state.position, null);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal(fixture.state.orders[0]?.status, "REJECTED");
});

test("BUY rejects unknown and unavailable fresh calendar resolutions", async () => {
  for (const sessionAtRevalidation of ["unknown", "unavailable"] as const) {
    const fixture = createFixture({ sessionAtRevalidation });
    const result = await execute(fixture);
    assert.equal(result.kind, "rejected", sessionAtRevalidation);
    if (result.kind === "rejected") assert.equal(result.eligibilityReason, "session_unknown");
    assert.equal(fixture.calls.calendar, 3, sessionAtRevalidation);
    assert.equal(fixture.state.trades.length, 0, sessionAtRevalidation);
    assert.equal(fixture.state.availableCashPaise, STARTING_CASH_PAISE, sessionAtRevalidation);
  }
});

test("BUY terminally records a definitive calendar rejection when transaction support is disabled", async () => {
  const fixture = createFixture({
    sessionAtRevalidation: "closed",
    transactionError: new MongoTransactionError("transaction_unsupported"),
  });
  const result = await execute(fixture);

  assert.equal(result.kind, "rejected");
  if (result.kind === "rejected") assert.equal(result.rejectionCode, "market_closed");
  assert.equal(fixture.state.orders.length, 0);
  assert.equal(fixture.state.trades.length, 0);
  assert.equal([...fixture.records.values()][0]?.status, "rejected");
  assert.equal((await execute(fixture)).kind, "rejected");
  assert.equal(fixture.calls.eligibility, 1);
  assert.equal(fixture.calls.sessionRevalidation, 1);
});
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mongoose, { type ClientSession } from "mongoose";
import { INDIAN_EXCHANGE_TIME_ZONE } from "../../server/src/domain/exchange-session.ts";
import type { ExchangeSessionCalendar } from "../../server/src/domain/exchange-session.ts";
import type { OrderSide } from "../../server/src/domain/trading.types.ts";
import { Order } from "../../server/src/models/order.model.ts";
import { OrderIdempotencyRecordModel } from "../../server/src/models/order-idempotency.model.ts";
import { Portfolio } from "../../server/src/models/portfolio.model.ts";
import { Position } from "../../server/src/models/position.model.ts";
import { Trade } from "../../server/src/models/trade.model.ts";
import { createBuyExecutionService, type BuyExecutionResult } from "../../server/src/services/buy-execution.service.ts";
import { createMarketOrderEligibilityService } from "../../server/src/services/market-order-eligibility.service.ts";
import { MongoTransactionError, withMongoTransaction } from "../../server/src/services/mongo-transaction.service.ts";
import { orderIdempotencyService } from "../../server/src/services/order-idempotency.service.ts";
import { orderLifecycle } from "../../server/src/services/order-lifecycle.service.ts";
import { fillPendingOrderForCoordinatedExecution } from "../../server/src/services/order-lifecycle.internal.ts";
import { STARTING_CASH_PAISE, initializePortfolio } from "../../server/src/services/portfolio-initialization.service.ts";
import { portfolioPersistence } from "../../server/src/services/portfolio-persistence.service.ts";
import { positionPersistence } from "../../server/src/services/position-persistence.service.ts";
import { createSellExecutionService, type SellExecutionResult } from "../../server/src/services/sell-execution.service.ts";
import {
  connectToTestDatabase,
  disconnectFromTestDatabase,
  prepareTestDatabase,
} from "../../server/src/test-database.ts";
import type { OrderLifecycleExecutionResult } from "../../server/src/services/order-lifecycle.service.ts";

const TEST_PRICE_PAISE = 10_000;
const MAX_QUOTE_AGE_MS = 120_000;

type ServiceOptions = Readonly<{
  priceForSymbol?: (symbol: string) => number;
  insideTransaction?: () => Promise<void>;
  afterPortfolioRead?: (userId: string, cashPaise: number | null) => Promise<void>;
  beforeQuote?: () => Promise<void>;
  observeSession?: (operation: string, session: ClientSession) => void;
  afterFill?: (side: OrderSide, result: OrderLifecycleExecutionResult) => void;
  reportUnknownCommitAfterCommit?: boolean;
}>;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function createBarrier(participantCount: number): () => Promise<void> {
  const released = deferred();
  let arrivals = 0;
  return async () => {
    arrivals += 1;
    if (arrivals >= participantCount) released.resolve();
    await released.promise;
  };
}

function tradingDateAt(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: INDIAN_EXCHANGE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const value = (type: "year" | "month" | "day") => parts.find((part) => part.type === type)?.value;
  const year = value("year");
  const month = value("month");
  const day = value("day");
  if (!year || !month || !day) throw new Error("Unable to create deterministic integration session evidence.");
  return `${year}-${month}-${day}`;
}

const integrationCalendar: ExchangeSessionCalendar = {
  resolveSession(exchange, instant) {
    const tradingDate = tradingDateAt(instant);
    const [year, month, day] = tradingDate.split("-").map(Number);
    const opensAt = new Date(Date.UTC(year!, month! - 1, day!) - 330 * 60_000);
    const closesAt = new Date(opensAt.getTime() + 24 * 60 * 60_000 - 1);
    return {
      status: "known",
      exchange,
      timeZone: INDIAN_EXCHANGE_TIME_ZONE,
      tradingDate,
      tradingDay: true,
      regularSession: { opensAt, closesAt },
      currentSession: "regular_continuous",
    };
  },
};

function createTradingServices(options: ServiceOptions = {}) {
  const eligibility = createMarketOrderEligibilityService({
    async fetchQuote(instrument) {
      await options.beforeQuote?.();
      const fetchedAt = new Date();
      const price = options.priceForSymbol?.(instrument.symbol) ?? TEST_PRICE_PAISE;
      return {
        exchange: instrument.exchange,
        symbol: instrument.symbol,
        currency: "INR",
        providerId: "task-11f-local-fixture",
        providerAt: new Date(fetchedAt.getTime() - 10),
        fetchedAt,
        dataMode: "realtime",
        freshness: "fresh",
        lastTradedPricePaise: price,
        openPaise: price,
        highPaise: price,
        lowPaise: price,
        previousClosePaise: price,
        volume: { value: 1_000, unit: "SHARES" },
      };
    },
  }, {
    clock: () => new Date(),
    calendar: integrationCalendar,
    maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
  });

  const observeSession = (operation: string, session: ClientSession) => {
    options.observeSession?.(operation, session);
  };
  const lifecycle = {
    ...orderLifecycle,
    async createPendingOrderInTransaction(input: Parameters<typeof orderLifecycle.createPendingOrderInTransaction>[0], session: ClientSession) {
      observeSession("lifecycle-create", session);
      return orderLifecycle.createPendingOrderInTransaction(input, session);
    },
    async rejectPendingOrderInTransaction(input: Parameters<typeof orderLifecycle.rejectPendingOrderInTransaction>[0], session: ClientSession) {
      observeSession("lifecycle-reject", session);
      return orderLifecycle.rejectPendingOrderInTransaction(input, session);
    },
    async rejectClaimedOrderInTransaction(input: Parameters<typeof orderLifecycle.rejectClaimedOrderInTransaction>[0], session: ClientSession) {
      observeSession("lifecycle-reject-claim", session);
      return orderLifecycle.rejectClaimedOrderInTransaction(input, session);
    },
  };
  const portfolio = {
    ...portfolioPersistence,
    async findForUser(userId: string, session: ClientSession) {
      observeSession("portfolio-read", session);
      const portfolioDocument = await portfolioPersistence.findForUser(userId, session);
      await options.afterPortfolioRead?.(userId, portfolioDocument?.availableCashPaise ?? null);
      return portfolioDocument;
    },
    async debitAvailableCash(userId: string, amountPaise: number, session: ClientSession) {
      observeSession("cash-debit", session);
      return portfolioPersistence.debitAvailableCash(userId, amountPaise, session);
    },
    async creditAvailableCash(userId: string, amountPaise: number, session: ClientSession) {
      observeSession("cash-credit", session);
      return portfolioPersistence.creditAvailableCash(userId, amountPaise, session);
    },
  };
  const position = {
    ...positionPersistence,
    async addPositionForPurchase(input: Parameters<typeof positionPersistence.addPositionForPurchase>[0], session: ClientSession) {
      observeSession("position-buy", session);
      return positionPersistence.addPositionForPurchase(input, session);
    },
    async removePositionForSale(input: Parameters<typeof positionPersistence.removePositionForSale>[0], session: ClientSession) {
      observeSession("position-sell", session);
      return positionPersistence.removePositionForSale(input, session);
    },
  };

  const sharedDependencies = {
    claimIdempotency: (userId: unknown, key: unknown, request: unknown) =>
      orderIdempotencyService.claim(userId, key, request),
    evaluateEligibility: (request: Parameters<typeof eligibility.evaluate>[0]) => eligibility.evaluate(request),
    revalidateSession: (evidence: unknown) => eligibility.revalidateSession(evidence),
    finalizeRejectedClaim: (claim: Parameters<typeof orderIdempotencyService.markRejected>[0], code: string) =>
      orderIdempotencyService.markRejected(claim, code),
    withTransaction: async <T>(work: (session: ClientSession) => Promise<T>) => {
      const result = await withMongoTransaction(async (session) => {
        observeSession("transaction", session);
        await options.insideTransaction?.();
        return work(session);
      });
      if (options.reportUnknownCommitAfterCommit) {
        throw new MongoTransactionError("transaction_commit_unknown");
      }
      return result;
    },
    lifecycle,
    portfolio,
    position,
    now: () => new Date(),
  };

  const buy = createBuyExecutionService({
    ...sharedDependencies,
    initializePortfolio,
    fillPendingOrderInTransaction: async (input, session) => {
      observeSession("lifecycle-fill", session);
      const result = await fillPendingOrderForCoordinatedExecution(orderLifecycle, input, session);
      if (result.kind === "filled") options.afterFill?.("BUY", result);
      return result;
    },
  });
  const sell = createSellExecutionService({
    ...sharedDependencies,
    fillPendingOrderInTransaction: async (input, session) => {
      observeSession("lifecycle-fill", session);
      const result = await fillPendingOrderForCoordinatedExecution(orderLifecycle, input, session);
      if (result.kind === "filled") options.afterFill?.("SELL", result);
      return result;
    },
  });
  return { buy, sell };
}

function makeRequest(side: OrderSide, symbol: string, quantity: number) {
  return { exchange: "NSE", symbol, side, orderType: "MARKET", quantity };
}

function filledBuy(result: BuyExecutionResult) {
  if (result.kind !== "filled") throw new Error(`Expected a filled BUY, got ${result.kind}.`);
  return result;
}

function filledSell(result: SellExecutionResult) {
  if (result.kind !== "filled") throw new Error(`Expected a filled SELL, got ${result.kind}.`);
  return result;
}

async function setCash(userId: string, amountPaise: number): Promise<void> {
  await initializePortfolio(userId);
  const update = await Portfolio.updateOne({ userId }, { $set: { availableCashPaise: amountPaise } }).exec();
  assert.equal(update.modifiedCount, 1);
}

async function seedPosition(userId: string, symbol: string, quantity: number, costBasisPaise: number): Promise<void> {
  await new Position({
    userId,
    exchange: "NSE",
    symbol,
    quantity,
    costBasisPaise,
  }).save();
}

test("Task 11F trading transactions and concurrency persist correctly in MongoDB", async (context) => {
  const runId = randomUUID();
  const userPrefix = `task-11f-${runId}-`;
  const userIds = new Set<string>();
  const user = (label: string) => {
    const userId = `${userPrefix}${label}`;
    userIds.add(userId);
    return userId;
  };
  const key = (label: string) => `task-11f-${runId}-${label}`;
  const ownsTestConnection = mongoose.connection.readyState === 0;
  const previousTransactionsEnabled = process.env.MONGODB_TRANSACTIONS_ENABLED;
  let database: Awaited<ReturnType<typeof connectToTestDatabase>> | undefined;
  let cleanupAuthorized = false;
  let testFailure: unknown;
  let hasTestFailure = false;

  try {
    assert.equal(ownsTestConnection, true, "The integration test requires an unused default Mongoose connection.");
    assert.equal(process.env.SIGNALIST_INTEGRATION_TESTS, "true", "The guarded integration runner must start this test.");
    process.env.MONGODB_TRANSACTIONS_ENABLED = "true";
    database = await connectToTestDatabase();
    await prepareTestDatabase();
    const ownerFilter = { userId: { $regex: `^${userPrefix}` } };
    const preexistingOwners = await Promise.all([
      Portfolio.exists(ownerFilter),
      Order.exists(ownerFilter),
      Trade.exists(ownerFilter),
      Position.exists(ownerFilter),
      OrderIdempotencyRecordModel.exists(ownerFilter),
    ]);
    assert.deepEqual(preexistingOwners, [null, null, null, null, null], "The unique run namespace must be unused before creating test data.");
    cleanupAuthorized = true;

    await context.test("commits BUY and SELL state through one MongoDB session", async () => {
      const userId = user("round-trip");
      const operationsBySession = new Map<ClientSession, Set<string>>();
      const services = createTradingServices({
        observeSession(operation, session) {
          assert.equal(session.inTransaction(), true);
          const operations = operationsBySession.get(session) ?? new Set<string>();
          operations.add(operation);
          operationsBySession.set(session, operations);
        },
      });

      const buy = filledBuy(await services.buy.execute({
        authenticatedUserId: userId,
        idempotencyKey: key("round-trip-buy"),
        request: makeRequest("BUY", "RELIANCE", 5),
      }));
      assert.equal(buy.grossValuePaise, 5 * TEST_PRICE_PAISE);

      const [portfolioAfterBuy, order, trade, position, completedClaim] = await Promise.all([
        Portfolio.findOne({ userId }).lean().exec(),
        Order.findById(buy.orderId).lean().exec(),
        Trade.findById(buy.tradeId).lean().exec(),
        Position.findOne({ userId, exchange: "NSE", symbol: "RELIANCE" }).lean().exec(),
        OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey: key("round-trip-buy") }).lean().exec(),
      ]);
      assert.ok(portfolioAfterBuy);
      assert.equal(portfolioAfterBuy.availableCashPaise, STARTING_CASH_PAISE - buy.grossValuePaise);
      assert.ok(order);
      assert.equal(order.status, "FILLED");
      assert.equal(order.filledQuantity, 5);
      assert.ok(trade);
      assert.equal(trade.orderId.toString(), buy.orderId);
      assert.equal(trade.fillSequence, 1);
      assert.equal(trade.side, "BUY");
      assert.equal(trade.grossValuePaise, buy.grossValuePaise);
      assert.ok(position);
      assert.deepEqual(
        { userId: position.userId, exchange: position.exchange, symbol: position.symbol, quantity: position.quantity, costBasisPaise: position.costBasisPaise },
        { userId, exchange: "NSE", symbol: "RELIANCE", quantity: 5, costBasisPaise: buy.grossValuePaise },
      );
      assert.ok(completedClaim);
      assert.equal(completedClaim.status, "completed");
      assert.equal(completedClaim.resultReference, buy.orderId);
      assert.equal(order.idempotencyRecordId?.toString(), completedClaim._id.toString());
      assert.equal(operationsBySession.size, 1);
      const buyOperations = [...operationsBySession.values()][0]!;
      assert.deepEqual([...buyOperations].sort(), [
        "cash-debit",
        "lifecycle-create",
        "lifecycle-fill",
        "portfolio-read",
        "position-buy",
        "transaction",
      ]);

      const partialSell = filledSell(await services.sell.execute({
        authenticatedUserId: userId,
        idempotencyKey: key("round-trip-partial-sell"),
        request: makeRequest("SELL", "RELIANCE", 2),
      }));
      assert.equal(partialSell.grossValuePaise, 2 * TEST_PRICE_PAISE);
      const [partialSellOrder, partialSellTrade, partialSellClaim] = await Promise.all([
        Order.findById(partialSell.orderId).lean().exec(),
        Trade.findById(partialSell.tradeId).lean().exec(),
        OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey: key("round-trip-partial-sell") }).lean().exec(),
      ]);
      assert.ok(partialSellOrder);
      assert.equal(partialSellOrder.status, "FILLED");
      assert.ok(partialSellTrade);
      assert.equal(partialSellTrade.side, "SELL");
      assert.equal(partialSellTrade.quantity, 2);
      assert.ok(partialSellClaim);
      assert.equal(partialSellClaim.status, "completed");
      assert.equal(partialSellClaim.resultReference, partialSell.orderId);
      const afterPartialSell = await Position.findOne({ userId, exchange: "NSE", symbol: "RELIANCE" }).lean().exec();
      assert.ok(afterPartialSell);
      assert.equal(afterPartialSell.quantity, 3);
      assert.equal(afterPartialSell.costBasisPaise, 3 * TEST_PRICE_PAISE);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise,
        STARTING_CASH_PAISE - buy.grossValuePaise + partialSell.grossValuePaise);

      const fullExit = filledSell(await services.sell.execute({
        authenticatedUserId: userId,
        idempotencyKey: key("round-trip-full-exit"),
        request: makeRequest("SELL", "RELIANCE", 3),
      }));
      assert.equal(fullExit.position, null);
      const [fullExitOrder, fullExitTrade, fullExitClaim] = await Promise.all([
        Order.findById(fullExit.orderId).lean().exec(),
        Trade.findById(fullExit.tradeId).lean().exec(),
        OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey: key("round-trip-full-exit") }).lean().exec(),
      ]);
      assert.ok(fullExitOrder);
      assert.equal(fullExitOrder.status, "FILLED");
      assert.ok(fullExitTrade);
      assert.equal(fullExitTrade.side, "SELL");
      assert.equal(fullExitTrade.quantity, 3);
      assert.ok(fullExitClaim);
      assert.equal(fullExitClaim.status, "completed");
      assert.equal(fullExitClaim.resultReference, fullExit.orderId);
      assert.equal(await Position.countDocuments({ userId, exchange: "NSE", symbol: "RELIANCE" }).exec(), 0);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, STARTING_CASH_PAISE);
      assert.equal(await Order.countDocuments({ userId, status: "FILLED" }).exec(), 3);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 3);
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId, status: "completed" }).exec(), 3);
      assert.equal(operationsBySession.size, 3);
      const sessionOperations = [...operationsBySession.values()];
      assert.deepEqual([...sessionOperations[0]!].sort(), [
        "cash-debit",
        "lifecycle-create",
        "lifecycle-fill",
        "portfolio-read",
        "position-buy",
        "transaction",
      ]);
      for (const operations of sessionOperations.slice(1)) {
        assert.deepEqual([...operations].sort(), [
          "cash-credit",
          "lifecycle-create",
          "lifecycle-fill",
          "portfolio-read",
          "position-sell",
          "transaction",
        ]);
      }
    });

    await context.test("replays persistent idempotency claims and rejects fingerprint conflicts", async () => {
      const userId = user("replay");
      const services = createTradingServices();
      const idempotencyKey = key("same-key-replay");
      const request = makeRequest("BUY", "TCS", 1);
      const first = filledBuy(await services.buy.execute({ authenticatedUserId: userId, idempotencyKey, request }));
      const replay = await services.buy.execute({ authenticatedUserId: userId, idempotencyKey, request });
      assert.equal(replay.kind, "replayed");
      if (replay.kind === "replayed") assert.equal(replay.resultReference, first.orderId);

      const conflict = await services.buy.execute({
        authenticatedUserId: userId,
        idempotencyKey,
        request: makeRequest("BUY", "TCS", 2),
      });
      assert.equal(conflict.kind, "idempotency_conflict");
      assert.equal(await Order.countDocuments({ userId }).exec(), 1);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 1);
      assert.equal(await Position.countDocuments({ userId }).exec(), 1);
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId }).exec(), 1);
    });

    await context.test("serializes concurrent same-key claims without duplicate execution", async () => {
      const userId = user("same-key-race");
      const quoteEntered = deferred();
      const releaseQuote = deferred();
      const services = createTradingServices({
        beforeQuote: async () => {
          quoteEntered.resolve();
          await releaseQuote.promise;
        },
      });
      const input = {
        authenticatedUserId: userId,
        idempotencyKey: key("same-key-concurrent"),
        request: makeRequest("BUY", "INFY", 1),
      };
      const firstExecution = services.buy.execute(input);
      await quoteEntered.promise;
      let secondResult: BuyExecutionResult | undefined;
      try {
        secondResult = await services.buy.execute(input);
      } finally {
        releaseQuote.resolve();
      }
      assert.ok(secondResult);
      assert.equal(secondResult.kind, "in_progress");
      const firstResult = filledBuy(await firstExecution);
      assert.equal(await Order.countDocuments({ userId }).exec(), 1);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 1);
      const claim = await OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey: input.idempotencyKey }).lean().exec();
      assert.ok(claim);
      assert.equal(claim.status, "completed");
      assert.equal(claim.resultReference, firstResult.orderId);
    });

    await context.test("rejects definitive insufficient-cash BUYs and persists terminal claim state", async () => {
      const userId = user("insufficient-cash");
      await setCash(userId, 0);
      const idempotencyKey = key("insufficient-cash-key");
      const result = await createTradingServices().buy.execute({
        authenticatedUserId: userId,
        idempotencyKey,
        request: makeRequest("BUY", "HDFCBANK", 1),
      });
      assert.equal(result.kind, "rejected");
      if (result.kind === "rejected") {
        assert.equal(result.rejectionCode, "insufficient_virtual_cash");
        assert.ok(result.orderId);
      }
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, 0);
      assert.equal(await Position.countDocuments({ userId }).exec(), 0);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 0);
      assert.equal(await Order.countDocuments({ userId, status: "REJECTED" }).exec(), 1);
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId, status: "rejected" }).exec(), 1);
    });

    await context.test("prevents two individually affordable BUYs from overspending shared cash", async () => {
      const userId = user("buy-cash-race");
      await setCash(userId, 1_000);
      const bothReadCash = createBarrier(2);
      let initialPortfolioReads = 0;
      const services = createTradingServices({
        priceForSymbol: () => 600,
        insideTransaction: createBarrier(2),
        afterPortfolioRead: async (readUserId, cashPaise) => {
          if (readUserId !== userId) return;
          if (initialPortfolioReads < 2) {
            initialPortfolioReads += 1;
            assert.equal(cashPaise, 1_000, "Both BUYs must observe the same individually affordable balance.");
            await bothReadCash();
          }
        },
      });
      const results = await Promise.all([
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("cash-race-a"), request: makeRequest("BUY", "INFY", 1) }),
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("cash-race-b"), request: makeRequest("BUY", "TCS", 1) }),
      ]);
      assert.equal(results.filter((result) => result.kind === "filled").length, 1);
      assert.equal(results.filter((result) => result.kind === "rejected").length, 1);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, 400);
      assert.ok((await Portfolio.findOne({ userId }).lean().exec())!.availableCashPaise >= 0);
      assert.equal(await Position.countDocuments({ userId }).exec(), 1);
      assert.equal(await Order.countDocuments({ userId, status: "FILLED" }).exec(), 1);
      assert.equal(await Order.countDocuments({ userId, status: "REJECTED" }).exec(), 1);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 1);
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId, status: "completed" }).exec(), 1);
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId, status: "rejected" }).exec(), 1);
    });

    await context.test("preserves same-position quantity and cost basis under concurrent BUYs", async () => {
      const userId = user("buy-existing-position-race");
      await setCash(userId, 1_000_000);
      await seedPosition(userId, "RELIANCE", 2, 20_000);
      const services = createTradingServices({ insideTransaction: createBarrier(2) });
      const results = await Promise.all([
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("same-position-buy-a"), request: makeRequest("BUY", "RELIANCE", 1) }),
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("same-position-buy-b"), request: makeRequest("BUY", "RELIANCE", 1) }),
      ]);
      assert.ok(results.every((result) => result.kind === "filled"));
      const position = await Position.findOne({ userId, exchange: "NSE", symbol: "RELIANCE" }).lean().exec();
      assert.ok(position);
      assert.equal(position.quantity, 4);
      assert.equal(position.costBasisPaise, 40_000);
      assert.equal(await Position.countDocuments({ userId, exchange: "NSE", symbol: "RELIANCE" }).exec(), 1);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, 980_000);
      assert.equal(await Order.countDocuments({ userId, status: "FILLED" }).exec(), 2);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 2);
    });

    await context.test("enforces unique Position identity for concurrent creation", async () => {
      const userId = user("buy-position-create-race");
      await setCash(userId, 1_000_000);
      const services = createTradingServices({ insideTransaction: createBarrier(2) });
      const results = await Promise.all([
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("position-create-a"), request: makeRequest("BUY", "INFY", 1) }),
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("position-create-b"), request: makeRequest("BUY", "INFY", 1) }),
      ]);
      const filledCount = results.filter((result) => result.kind === "filled").length;
      assert.ok(filledCount >= 1);
      const position = await Position.findOne({ userId, exchange: "NSE", symbol: "INFY" }).lean().exec();
      assert.ok(position);
      assert.equal(position.quantity, filledCount);
      assert.equal(await Position.countDocuments({ userId, exchange: "NSE", symbol: "INFY" }).exec(), 1);
      assert.equal(await Order.countDocuments({ userId, status: "FILLED" }).exec(), filledCount);
      assert.equal(await Trade.countDocuments({ userId }).exec(), filledCount);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise,
        1_000_000 - filledCount * TEST_PRICE_PAISE);
    });

    await context.test("supports concurrent purchases of different instruments for one user", async () => {
      const userId = user("buy-different-instruments");
      await setCash(userId, 1_000_000);
      const services = createTradingServices({ insideTransaction: createBarrier(2) });
      const results = await Promise.all([
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("different-instrument-a"), request: makeRequest("BUY", "INFY", 2) }),
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("different-instrument-b"), request: makeRequest("BUY", "TCS", 3) }),
      ]);
      assert.ok(results.every((result) => result.kind === "filled"));
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise,
        1_000_000 - 5 * TEST_PRICE_PAISE);
      assert.equal(await Position.countDocuments({ userId }).exec(), 2);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 2);
    });

    await context.test("prevents concurrent SELLs from selling the same shares twice", async () => {
      const userId = user("sell-quantity-race");
      await setCash(userId, 10_000);
      await seedPosition(userId, "RELIANCE", 3, 3_001);
      const services = createTradingServices({
        priceForSymbol: () => 100,
        insideTransaction: createBarrier(2),
      });
      const results = await Promise.all([
        services.sell.execute({ authenticatedUserId: userId, idempotencyKey: key("sell-race-a"), request: makeRequest("SELL", "RELIANCE", 2) }),
        services.sell.execute({ authenticatedUserId: userId, idempotencyKey: key("sell-race-b"), request: makeRequest("SELL", "RELIANCE", 2) }),
      ]);
      assert.equal(results.filter((result) => result.kind === "filled").length, 1);
      assert.equal(results.filter((result) => result.kind === "rejected").length, 1);
      const position = await Position.findOne({ userId, exchange: "NSE", symbol: "RELIANCE" }).lean().exec();
      assert.ok(position);
      assert.equal(position.quantity, 1);
      assert.equal(position.costBasisPaise, 1_001);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, 10_200);
      assert.equal(await Order.countDocuments({ userId, status: "FILLED" }).exec(), 1);
      assert.equal(await Order.countDocuments({ userId, status: "REJECTED" }).exec(), 1);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 1);
    });

    await context.test("serializes a concurrent BUY and SELL on the same Position", async () => {
      const userId = user("buy-sell-race");
      await setCash(userId, 10_000);
      await seedPosition(userId, "TCS", 1, TEST_PRICE_PAISE);
      const services = createTradingServices({ insideTransaction: createBarrier(2) });
      const [buyResult, sellResult] = await Promise.all([
        services.buy.execute({ authenticatedUserId: userId, idempotencyKey: key("buy-sell-race-buy"), request: makeRequest("BUY", "TCS", 1) }),
        services.sell.execute({ authenticatedUserId: userId, idempotencyKey: key("buy-sell-race-sell"), request: makeRequest("SELL", "TCS", 1) }),
      ]);
      filledBuy(buyResult);
      filledSell(sellResult);
      const position = await Position.findOne({ userId, exchange: "NSE", symbol: "TCS" }).lean().exec();
      assert.ok(position);
      assert.equal(position.quantity, 1);
      assert.equal(position.costBasisPaise, TEST_PRICE_PAISE);
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, 10_000);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 2);
    });

    await context.test("rolls back all BUY transaction writes while retaining its pre-transaction claim", async () => {
      const userId = user("buy-rollback");
      const services = createTradingServices({
        afterFill(_side, result) {
          if (result.kind === "filled") throw new Error("Task 11F injected failure after lifecycle writes.");
        },
      });
      const execution = await services.buy.execute({
        authenticatedUserId: userId,
        idempotencyKey: key("buy-rollback-key"),
        request: makeRequest("BUY", "RELIANCE", 2),
      });
      assert.equal(execution.kind, "transaction_aborted");
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, STARTING_CASH_PAISE);
      assert.equal(await Position.countDocuments({ userId }).exec(), 0);
      assert.equal(await Order.countDocuments({ userId }).exec(), 0);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 0);
      const claim = await OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey: key("buy-rollback-key") }).lean().exec();
      assert.ok(claim);
      assert.equal(claim.status, "in_progress");
      const retry = await createTradingServices().buy.execute({
        authenticatedUserId: userId,
        idempotencyKey: key("buy-rollback-key"),
        request: makeRequest("BUY", "RELIANCE", 2),
      });
      assert.equal(retry.kind, "in_progress");
    });

    await context.test("rolls back all SELL transaction writes while retaining its pre-transaction claim", async () => {
      const userId = user("sell-rollback");
      await setCash(userId, 10_000);
      await seedPosition(userId, "RELIANCE", 3, 30_000);
      const services = createTradingServices({
        afterFill(_side, result) {
          if (result.kind === "filled") throw new Error("Task 11F injected failure after lifecycle writes.");
        },
      });
      const execution = await services.sell.execute({
        authenticatedUserId: userId,
        idempotencyKey: key("sell-rollback-key"),
        request: makeRequest("SELL", "RELIANCE", 2),
      });
      assert.equal(execution.kind, "transaction_aborted");
      assert.equal((await Portfolio.findOne({ userId }).lean().exec())?.availableCashPaise, 10_000);
      const position = await Position.findOne({ userId, exchange: "NSE", symbol: "RELIANCE" }).lean().exec();
      assert.ok(position);
      assert.equal(position.quantity, 3);
      assert.equal(position.costBasisPaise, 30_000);
      assert.equal(await Order.countDocuments({ userId }).exec(), 0);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 0);
      const claim = await OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey: key("sell-rollback-key") }).lean().exec();
      assert.ok(claim);
      assert.equal(claim.status, "in_progress");
    });

    await context.test("does not retry or release a claim after a simulated lost commit response", async () => {
      const userId = user("unknown-commit");
      let quoteRequests = 0;
      const services = createTradingServices({
        beforeQuote: async () => { quoteRequests += 1; },
        reportUnknownCommitAfterCommit: true,
      });
      const idempotencyKey = key("unknown-commit-key");
      const result = await services.buy.execute({
        authenticatedUserId: userId,
        idempotencyKey,
        request: makeRequest("BUY", "INFY", 1),
      });
      assert.equal(result.kind, "transaction_commit_unknown");
      assert.equal(await Order.countDocuments({ userId, status: "FILLED" }).exec(), 1);
      assert.equal(await Trade.countDocuments({ userId }).exec(), 1);
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId, status: "completed" }).exec(), 1);
      const replay = await createTradingServices({ beforeQuote: async () => { quoteRequests += 1; } }).buy.execute({
        authenticatedUserId: userId,
        idempotencyKey,
        request: makeRequest("BUY", "INFY", 1),
      });
      assert.equal(replay.kind, "replayed");
      assert.equal(quoteRequests, 1, "A completed claim replay must not fetch another quote or re-execute.");
    });

    await context.test("isolates same-key claims, cash, and Positions across users", async () => {
      const userA = user("cross-user-a");
      const userB = user("cross-user-b");
      const services = createTradingServices({ insideTransaction: createBarrier(2) });
      const sharedKey = key("cross-user-shared-key");
      const results = await Promise.all([
        services.buy.execute({ authenticatedUserId: userA, idempotencyKey: sharedKey, request: makeRequest("BUY", "TCS", 2) }),
        services.buy.execute({ authenticatedUserId: userB, idempotencyKey: sharedKey, request: makeRequest("BUY", "TCS", 2) }),
      ]);
      assert.ok(results.every((result) => result.kind === "filled"));
      assert.equal(await OrderIdempotencyRecordModel.countDocuments({ idempotencyKey: sharedKey }).exec(), 2);
      for (const ownerId of [userA, userB]) {
        assert.equal((await Portfolio.findOne({ userId: ownerId }).lean().exec())?.availableCashPaise,
          STARTING_CASH_PAISE - 2 * TEST_PRICE_PAISE);
        assert.equal(await Position.countDocuments({ userId: ownerId, exchange: "NSE", symbol: "TCS", quantity: 2 }).exec(), 1);
        assert.equal(await Order.countDocuments({ userId: ownerId, status: "FILLED" }).exec(), 1);
        assert.equal(await Trade.countDocuments({ userId: ownerId }).exec(), 1);
        assert.equal(await OrderIdempotencyRecordModel.countDocuments({ userId: ownerId, idempotencyKey: sharedKey }).exec(), 1);
      }

      const beforeA = await Position.findOne({ userId: userA, exchange: "NSE", symbol: "TCS" }).lean().exec();
      const userBSell = await createTradingServices().sell.execute({
        authenticatedUserId: userB,
        idempotencyKey: key("cross-user-isolation-sell"),
        request: makeRequest("SELL", "TCS", 3),
      });
      assert.equal(userBSell.kind, "rejected");
      assert.equal((await Position.findOne({ userId: userA, exchange: "NSE", symbol: "TCS" }).lean().exec())?.quantity,
        beforeA?.quantity);
      assert.equal((await Portfolio.findOne({ userId: userA }).lean().exec())?.availableCashPaise,
        STARTING_CASH_PAISE - 2 * TEST_PRICE_PAISE);
    });
  } catch (error) {
    hasTestFailure = true;
    testFailure = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (database && cleanupAuthorized && userIds.size > 0) {
      const owners = [...userIds];
      try {
        await Promise.all([
          OrderIdempotencyRecordModel.deleteMany({ userId: { $in: owners } }).exec(),
          Trade.deleteMany({ userId: { $in: owners } }).exec(),
          Order.deleteMany({ userId: { $in: owners } }).exec(),
          Position.deleteMany({ userId: { $in: owners } }).exec(),
          Portfolio.deleteMany({ userId: { $in: owners } }).exec(),
        ]);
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
    if (previousTransactionsEnabled === undefined) delete process.env.MONGODB_TRANSACTIONS_ENABLED;
    else process.env.MONGODB_TRANSACTIONS_ENABLED = previousTransactionsEnabled;

    if (cleanupErrors.length > 0) {
      const errors = hasTestFailure ? [testFailure, ...cleanupErrors] : cleanupErrors;
      throw new AggregateError(errors, "Trading integration test or scoped cleanup failed.");
    }
  }
});
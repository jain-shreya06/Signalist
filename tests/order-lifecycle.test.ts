import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { Types, type ClientSession } from "mongoose";
import { createMarketOrderRequestFingerprint } from "../server/src/domain/order-idempotency.ts";
import { validateMarketOrderRequest } from "../server/src/domain/market-order-request.ts";
import { INDIAN_EXCHANGE_TIME_ZONE, type ExchangeSessionCalendar } from "../server/src/domain/exchange-session.ts";
import type { OrderDocument } from "../server/src/models/order.model.ts";
import type { OrderIdempotencyRecord } from "../server/src/models/order-idempotency.model.ts";
import type { TradeDocument } from "../server/src/models/trade.model.ts";
import type { NotificationEvent } from "../server/src/domain/notifications.ts";
import { MongoTransactionError } from "../server/src/services/mongo-transaction.service.ts";
import {
  createMarketOrderEligibilityService,
  type MarketOrderEligibilityResult,
} from "../server/src/services/market-order-eligibility.service.ts";
import { fillPendingOrderForCoordinatedExecution } from "../server/src/services/order-lifecycle.internal.ts";
import * as orderLifecycleModule from "../server/src/services/order-lifecycle.service.ts";
import { createOrderLifecycleService } from "../server/src/services/order-lifecycle.service.ts";

const USER_ID = "authenticated-user-1";
const USER_B = "authenticated-user-2";
const KEY = "market-order-key-0001";
const RECORD_ID = "507f1f77bcf86cd799439011";
const FIXED_NOW = new Date("2026-01-05T04:00:00.000Z");
const SESSION = { inTransaction: () => true } as unknown as ClientSession;
const REQUEST = validateMarketOrderRequest({
  exchange: "NSE",
  symbol: "reliance",
  side: "BUY",
  orderType: "MARKET",
  quantity: 5,
});
assert.equal(REQUEST.success, true);
if (!REQUEST.success) throw new Error("Test order request is invalid.");

async function makeEligibility(overrides: {
  request?: unknown;
  quote?: Record<string, unknown>;
  evaluatedAt?: Date;
} = {}, revalidate = true): Promise<MarketOrderEligibilityResult> {
  const evaluatedAt = overrides.evaluatedAt ?? FIXED_NOW;
  const quote = {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "mock-provider",
    providerAt: new Date(evaluatedAt.getTime() - 1_000),
    fetchedAt: new Date(evaluatedAt),
    dataMode: "realtime",
    freshness: "fresh",
    lastTradedPricePaise: 25_000,
    openPaise: 24_900,
    highPaise: 25_100,
    lowPaise: 24_800,
    previousClosePaise: 24_950,
    volume: { value: 100_000, unit: "SHARES" },
    ...overrides.quote,
  };
  const calendar: ExchangeSessionCalendar = {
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
  const service = createMarketOrderEligibilityService({
    fetchQuote: async () => quote,
  }, { clock: () => new Date(evaluatedAt), calendar });
  const initial = await service.evaluate(overrides.request ?? REQUEST.request);
  return revalidate && initial.eligible ? service.revalidateSession(initial) : initial;
}

function makeClaim() {
  return {
    recordId: RECORD_ID,
    userId: USER_ID,
    idempotencyKey: KEY,
    requestFingerprint: createMarketOrderRequestFingerprint(USER_ID, REQUEST.request),
  };
}

function createFixture(options: {
  failTradeCreation?: boolean;
  failOrderCreation?: boolean;
  failIdempotencyFinalization?: boolean;
  failNotificationPersistence?: boolean;
  transactionError?: MongoTransactionError;
  now?: Date;
} = {}) {
  const claim = makeClaim();
  let idempotencyRecord: OrderIdempotencyRecord = {
    ...claim,
    status: "in_progress",
  };
  const orders = new Map<string, OrderDocument>();
  let trades: TradeDocument[] = [];
  let notificationEvents: NotificationEvent[] = [];
  const indexCalls: string[] = [];
  const sessions: ClientSession[] = [];

  const dependencies = {
    ensureOrderIndexes: async () => { indexCalls.push("orders"); },
    ensureTradeIndexes: async () => { indexCalls.push("trades"); },
    ensureIdempotencyIndexes: async () => { indexCalls.push("idempotency"); },
    ensureNotificationIndexes: async () => { indexCalls.push("notifications"); },
    async withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
      if (options.transactionError) throw options.transactionError;
      const orderSnapshot = new Map(
        [...orders.entries()].map(([id, order]) => [id, { ...order }] as const),
      );
      const tradeSnapshot = [...trades];
      const notificationSnapshot = [...notificationEvents];
      const recordSnapshot = { ...idempotencyRecord };
      try {
        return await work(SESSION);
      } catch {
        orders.clear();
        for (const [id, order] of orderSnapshot) orders.set(id, order as OrderDocument);
        trades = tradeSnapshot;
        notificationEvents = notificationSnapshot;
        idempotencyRecord = recordSnapshot;
        throw new MongoTransactionError("transaction_aborted");
      }
    },
    idempotency: {
      findByIdentity: async (userId: string, key: string, session?: ClientSession) => {
        sessions.push(session as ClientSession);
        return idempotencyRecord.userId === userId && idempotencyRecord.idempotencyKey === key
          ? idempotencyRecord
          : null;
      },
      findByRecordId: async (recordId: string, session?: ClientSession) => {
        sessions.push(session as ClientSession);
        return idempotencyRecord.recordId === recordId ? idempotencyRecord : null;
      },
      finalize: async (record: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint">, finalState: {
        status: "completed"; resultReference: string;
      } | { status: "rejected"; rejectionCode: string }, session?: ClientSession) => {
        sessions.push(session as ClientSession);
        if (
          options.failIdempotencyFinalization ||
          idempotencyRecord.recordId !== record.recordId ||
          idempotencyRecord.userId !== record.userId ||
          idempotencyRecord.requestFingerprint !== record.requestFingerprint ||
          idempotencyRecord.status !== "in_progress"
        ) return false;
        idempotencyRecord = { ...idempotencyRecord, ...finalState };
        return true;
      },
    },
    async createOrder(fields: Record<string, unknown>, session: ClientSession) {
      sessions.push(session);
      if (options.failOrderCreation) {
        throw Object.assign(new Error("duplicate order association"), {
          code: 11000,
          keyPattern: { idempotencyRecordId: 1 },
        });
      }
      const id = new Types.ObjectId();
      const order = {
        _id: id,
        ...fields,
        idempotencyRecordId: new Types.ObjectId(fields.idempotencyRecordId as string),
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
      } as unknown as OrderDocument;
      orders.set(id.toString(), order);
      return order;
    },
    async findOrderForIdempotency(userId: string, idempotencyRecordId: string, session: ClientSession) {
      sessions.push(session);
      return [...orders.values()].find((order) =>
        order.userId === userId && order.idempotencyRecordId?.toString() === idempotencyRecordId,
      ) ?? null;
    },
    async findOrderById(orderId: string, session: ClientSession) {
      sessions.push(session);
      return orders.get(orderId) ?? null;
    },
    async findOrder(orderId: string, userId: string, session: ClientSession) {
      sessions.push(session);
      const order = orders.get(orderId);
      return order?.userId === userId ? order : null;
    },
    async transitionPendingToFilled(
      orderId: string,
      userId: string,
      quantity: number,
      execution: NonNullable<OrderDocument["execution"]>,
      completedAt: Date,
      session: ClientSession,
    ) {
      sessions.push(session);
      const order = orders.get(orderId);
      if (!order || order.userId !== userId || order.status !== "PENDING" || order.filledQuantity !== 0) {
        return false;
      }
      Object.assign(order, { status: "FILLED", filledQuantity: quantity, execution, completedAt });
      return true;
    },
    async transitionPendingToRejected(
      orderId: string,
      userId: string,
      rejectionCode: string,
      rejectedAt: Date,
      session: ClientSession,
    ) {
      sessions.push(session);
      const order = orders.get(orderId);
      if (!order || order.userId !== userId || order.status !== "PENDING" || order.filledQuantity !== 0) {
        return false;
      }
      Object.assign(order, { status: "REJECTED", rejectionCode, rejectedAt });
      return true;
    },
    async transitionPendingToReconciliationRequired(
      orderId: string,
      userId: string,
      reconciliationRequiredAt: Date,
      session: ClientSession,
    ) {
      sessions.push(session);
      const order = orders.get(orderId);
      if (!order || order.userId !== userId || order.status !== "PENDING" || order.filledQuantity !== 0) {
        return false;
      }
      Object.assign(order, { status: "RECONCILIATION_REQUIRED", reconciliationRequiredAt });
      return true;
    },
    async createTrade(fields: Record<string, unknown>, session: ClientSession) {
      sessions.push(session);
      if (options.failTradeCreation) throw new Error("private trade persistence failure");
      const trade = { _id: new Types.ObjectId(), ...fields } as unknown as TradeDocument;
      trades.push(trade);
      return trade;
    },
    async persistNotification(event: NotificationEvent, session: ClientSession) {
      sessions.push(session);
      notificationEvents.push(event);
      if (options.failNotificationPersistence) throw new Error("notification persistence failed");
    },
    now: () => options.now ?? FIXED_NOW,
  };

  const service = createOrderLifecycleService(dependencies);
  return {
    service,
    withTransaction: dependencies.withTransaction,
    claim,
    orders,
    trades: () => trades,
    notificationEvents: () => notificationEvents,
    idempotencyRecord: () => idempotencyRecord,
    indexCalls,
    sessions,
  };
}

async function createPending(fixture: ReturnType<typeof createFixture>): Promise<string> {
  const result = await fixture.service.createPendingOrder({ userId: USER_ID, request: REQUEST.request, claim: fixture.claim });
  assert.equal(result.kind, "created");
  if (result.kind !== "created") throw new Error(`Unexpected order result: ${result.kind}`);
  return result.orderId;
}

async function fillInTransaction(
  fixture: ReturnType<typeof createFixture>,
  input: { userId: unknown; orderId: unknown; eligibility: unknown },
) {
  let abortResult: Awaited<ReturnType<typeof fillPendingOrderForCoordinatedExecution>> | undefined;
  try {
    return await fixture.withTransaction(async (session) => {
      const result = await fillPendingOrderForCoordinatedExecution(fixture.service, input, session);
      if (result.kind === "transaction_required" || result.kind === "idempotency_finalize_failed") {
        abortResult = result;
        throw new Error("Lifecycle fill must abort its transaction.");
      }
      return result;
    });
  } catch {
    return abortResult ?? { kind: "transaction_aborted" as const };
  }
}

test("public lifecycle module and service expose no standalone fill operation", () => {
  const fixture = createFixture();
  for (const fillName of ["fillPendingOrder", "fillPendingOrderInTransaction", "fillPendingConditionalOrderInTransaction"]) {
    assert.equal(fillName in fixture.service, false);
    assert.equal(fillName in orderLifecycleModule, false);
    assert.equal(fillName in orderLifecycleModule.orderLifecycle, false);
  }
});

test("only BUY and SELL orchestrators import the internal lifecycle fill adapter", async () => {
  const serviceDirectory = new URL("../server/src/services/", import.meta.url);
  const serviceFiles = await readdir(serviceDirectory);
  const adapterImport = /import\s*\{\s*fillPendingOrderForCoordinatedExecution\s*\}\s*from\s*["']\.\/order-lifecycle\.internal\.js["']/s;
  const callers: string[] = [];

  for (const file of serviceFiles.filter((name) => name.endsWith(".ts"))) {
    const source = await readFile(new URL(file, serviceDirectory), "utf8");
    if (adapterImport.test(source)) callers.push(file);
  }

  assert.deepEqual(callers.sort(), ["buy-execution.service.ts", "sell-execution.service.ts"]);
  for (const file of callers) {
    const source = await readFile(new URL(file, serviceDirectory), "utf8");
    assert.match(source, /fillPendingOrderForCoordinatedExecution\(orderLifecycle,\s*input,\s*session\)/);
  }
});

test("initial eligibility evidence cannot authorize the internal fill operation", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  const initialEligibility = await makeEligibility({}, false);

  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_ID,
    orderId,
    eligibility: initialEligibility,
  }), { kind: "invalid_execution_evidence" });
  assert.equal(fixture.orders.get(orderId)?.status, "PENDING");
  assert.equal(fixture.trades().length, 0);
  assert.equal(fixture.idempotencyRecord().status, "in_progress");
});

test("lifecycle creates an owned pending MARKET order from its matching idempotency claim once", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  const order = fixture.orders.get(orderId)!;
  assert.equal(order.userId, USER_ID);
  assert.equal(order.exchange, "NSE");
  assert.equal(order.symbol, "RELIANCE");
  assert.equal(order.side, "BUY");
  assert.equal(order.orderType, "MARKET");
  assert.equal(order.quantity, 5);
  assert.equal(order.filledQuantity, 0);
  assert.equal(order.status, "PENDING");
  assert.equal(order.idempotencyRecordId?.toString(), RECORD_ID);
  assert.deepEqual(await fixture.service.createPendingOrder({
    userId: USER_ID,
    request: REQUEST.request,
    claim: fixture.claim,
  }), { kind: "claim_not_available" });
  assert.equal(fixture.orders.size, 1);
  assert.deepEqual(fixture.indexCalls.sort(), ["idempotency", "notifications", "orders", "trades"]);
});

test("lifecycle refuses a claim with altered canonical request fingerprint", async () => {
  const fixture = createFixture();
  assert.deepEqual(await fixture.service.createPendingOrder({
    userId: USER_ID,
    request: { ...REQUEST.request, quantity: 6 },
    claim: fixture.claim,
  }), { kind: "invalid_input" });
  assert.equal(fixture.orders.size, 0);
});

test("order idempotency-association duplicate-key races never claim a second order", async () => {
  const fixture = createFixture({ failOrderCreation: true });
  assert.deepEqual(await fixture.service.createPendingOrder({
    userId: USER_ID,
    request: REQUEST.request,
    claim: fixture.claim,
  }), { kind: "transaction_aborted" });
  assert.equal(fixture.orders.size, 0);
});

test("valid full fill persists one Trade with matching identity and quote provenance", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  const result = await fillInTransaction(fixture, {
    userId: USER_ID,
    orderId,
    eligibility: await makeEligibility(),
  });
  assert.equal(result.kind, "filled");
  assert.equal(fixture.trades().length, 1);
  const order = fixture.orders.get(orderId)!;
  const trade = fixture.trades()[0]!;
  assert.equal(order.status, "FILLED");
  assert.equal(order.filledQuantity, order.quantity);
  assert.equal(order.execution?.executionPricePaise, 25_000);
  assert.equal(order.execution?.providerId, "mock-provider");
  assert.equal(trade.orderId.toString(), orderId);
  assert.equal(trade.userId, USER_ID);
  assert.equal(trade.exchange, order.exchange);
  assert.equal(trade.symbol, order.symbol);
  assert.equal(trade.side, order.side);
  assert.equal(trade.quantity, order.filledQuantity);
  assert.equal(trade.fillSequence, 1);
  assert.equal(trade.executionPricePaise, 25_000);
  assert.equal(trade.grossValuePaise, 125_000);
  assert.equal(trade.currency, "INR");
  assert.equal(trade.dataMode, "realtime");
  assert.equal(fixture.idempotencyRecord().status, "completed");
  assert.equal(fixture.idempotencyRecord().resultReference, orderId);
  assert.equal(fixture.notificationEvents().length, 1);
  assert.equal(fixture.notificationEvents()[0]?.eventType, "ORDER_FILLED");
  assert.equal(fixture.notificationEvents()[0]?.sourceEventId, `trade:${trade._id.toString()}:order_filled`);
  assert.ok(fixture.sessions.every((session) => session === SESSION));
});

test("lifecycle in-transaction methods create and fill using the caller's single session", async () => {
  const fixture = createFixture();
  await fixture.service.prepare();
  const eligibility = await makeEligibility();
  const result = await fixture.withTransaction(async (session) => {
    const created = await fixture.service.createPendingOrderInTransaction({
      userId: USER_ID,
      request: REQUEST.request,
      claim: fixture.claim,
    }, session);
    assert.equal(created.kind, "created");
    if (created.kind !== "created") throw new Error("Expected a pending order.");
    return fillPendingOrderForCoordinatedExecution(fixture.service, {
      userId: USER_ID,
      orderId: created.orderId,
      eligibility,
    }, session);
  });

  assert.equal(result.kind, "filled");
  if (result.kind !== "filled") return;
  assert.equal(result.execution.executionPricePaise, 25_000);
  assert.equal(result.execution.providerId, "mock-provider");
  assert.equal(fixture.orders.get(result.orderId)?.status, "FILLED");
  assert.equal(fixture.trades().length, 1);
  assert.equal(fixture.idempotencyRecord().status, "completed");
  assert.ok(fixture.sessions.every((session) => session === SESSION));
});

test("rejected order has zero fill, stable rejection code, and no Trade", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  const result = await fixture.service.rejectPendingOrder({
    userId: USER_ID,
    orderId,
    rejectionCode: "market_closed",
  });
  assert.deepEqual(result, { kind: "rejected", orderId, rejectionCode: "market_closed" });
  const order = fixture.orders.get(orderId)!;
  assert.equal(order.status, "REJECTED");
  assert.equal(order.filledQuantity, 0);
  assert.equal(order.rejectionCode, "market_closed");
  assert.ok(order.rejectedAt instanceof Date);
  assert.equal(order.execution, undefined);
  assert.equal(fixture.trades().length, 0);
  assert.equal(fixture.idempotencyRecord().status, "rejected");
  assert.equal(fixture.idempotencyRecord().rejectionCode, "market_closed");
  assert.equal(fixture.notificationEvents().length, 1);
  assert.equal(fixture.notificationEvents()[0]?.eventType, "ORDER_REJECTED");
});

test("holds an eligible conditional order for reconciliation without creating a fill or notification", async () => {
  const fixture = createFixture();
  const orderId = new Types.ObjectId().toString();
  const requiredAt = new Date(FIXED_NOW.getTime());
  fixture.orders.set(orderId, {
    _id: new Types.ObjectId(orderId),
    userId: USER_ID,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 3,
    filledQuantity: 0,
    limitPricePaise: 1_000,
    status: "PENDING",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as unknown as OrderDocument);

  const first = await fixture.service.markConditionalOrderForReconciliation(orderId);
  const second = await fixture.service.markConditionalOrderForReconciliation(orderId);

  assert.deepEqual(first, { kind: "reconciliation_required", orderId });
  assert.deepEqual(second, { kind: "already_reconciliation_required", orderId });
  assert.equal(fixture.orders.get(orderId)?.status, "RECONCILIATION_REQUIRED");
  assert.equal(fixture.orders.get(orderId)?.reconciliationRequiredAt?.getTime(), requiredAt.getTime());
  assert.equal(fixture.trades().length, 0);
  assert.deepEqual(fixture.notificationEvents(), []);
});

test("invalid rejection codes, mismatched request, and wrong owner cannot change order state", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  assert.deepEqual(await fixture.service.rejectPendingOrder({
    userId: USER_ID, orderId, rejectionCode: "database password leaked",
  }), { kind: "invalid_input" });
  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_B, orderId, eligibility: await makeEligibility(),
  }), { kind: "order_not_found" });
  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_ID,
    orderId,
    eligibility: await makeEligibility({ request: { ...REQUEST.request, side: "SELL" } }),
  }), { kind: "request_mismatch" });
  assert.equal(fixture.orders.get(orderId)?.status, "PENDING");
  assert.equal(fixture.trades().length, 0);
});

test("invalid, delayed, or mismatched execution evidence is rejected", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  for (const eligibility of [
    await makeEligibility({ quote: { dataMode: "delayed" } }),
    await makeEligibility({ quote: { exchange: "BSE" } }),
    await makeEligibility({ quote: { providerAt: new Date("invalid") } }),
    { eligible: true, request: REQUEST.request, quote: { dataMode: "realtime" } },
  ]) {
    assert.deepEqual(await fillInTransaction(fixture, { userId: USER_ID, orderId, eligibility }), {
      kind: "invalid_execution_evidence",
    });
  }
  assert.equal(fixture.orders.get(orderId)?.status, "PENDING");
});

test("verified quote evidence that ages beyond its configured threshold cannot be filled", async () => {
  const fixture = createFixture({ now: new Date(FIXED_NOW.getTime() + 5_001) });
  const orderId = await createPending(fixture);
  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_ID,
    orderId,
    eligibility: await makeEligibility(),
  }), { kind: "invalid_execution_evidence" });
  assert.equal(fixture.orders.get(orderId)?.status, "PENDING");
  assert.equal(fixture.trades().length, 0);
});

test("verified quote cannot be recorded after its regular session has closed", async () => {
  const fixture = createFixture({ now: new Date("2026-01-05T10:00:00.000Z") });
  const orderId = await createPending(fixture);
  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_ID,
    orderId,
    eligibility: await makeEligibility({ evaluatedAt: new Date("2026-01-05T09:59:58.000Z") }),
  }), { kind: "invalid_execution_evidence" });
  assert.equal(fixture.orders.get(orderId)?.status, "PENDING");
  assert.equal(fixture.trades().length, 0);
});

test("order cannot be filled or rejected twice, and full-fill sequence stays singular", async () => {
  const fixture = createFixture();
  const orderId = await createPending(fixture);
  assert.equal((await fillInTransaction(fixture, {
    userId: USER_ID, orderId, eligibility: await makeEligibility(),
  })).kind, "filled");
  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_ID, orderId, eligibility: await makeEligibility(),
  }), { kind: "order_not_pending" });
  assert.deepEqual(await fixture.service.rejectPendingOrder({
    userId: USER_ID, orderId, rejectionCode: "market_closed",
  }), { kind: "order_not_pending" });
  assert.equal(fixture.trades().length, 1);
});

test("trade or idempotency finalization failures roll back every lifecycle write", async () => {
  const tradeFailure = createFixture({ failTradeCreation: true });
  const tradeOrderId = await createPending(tradeFailure);
  assert.deepEqual(await fillInTransaction(tradeFailure, {
    userId: USER_ID, orderId: tradeOrderId, eligibility: await makeEligibility(),
  }), { kind: "transaction_aborted" });
  assert.equal(tradeFailure.orders.get(tradeOrderId)?.status, "PENDING");
  assert.equal(tradeFailure.trades().length, 0);
  assert.equal(tradeFailure.idempotencyRecord().status, "in_progress");

  const finalizeFailure = createFixture({ failIdempotencyFinalization: true });
  const finalizeOrderId = await createPending(finalizeFailure);
  assert.deepEqual(await fillInTransaction(finalizeFailure, {
    userId: USER_ID, orderId: finalizeOrderId, eligibility: await makeEligibility(),
  }), { kind: "idempotency_finalize_failed" });
  assert.equal(finalizeFailure.orders.get(finalizeOrderId)?.status, "PENDING");
  assert.equal(finalizeFailure.trades().length, 0);
  assert.equal(finalizeFailure.idempotencyRecord().status, "in_progress");
});

test("notification persistence shares the fill transaction and cannot outlive an aborted source event", async () => {
  const fixture = createFixture({ failNotificationPersistence: true });
  const orderId = await createPending(fixture);
  assert.deepEqual(await fillInTransaction(fixture, {
    userId: USER_ID,
    orderId,
    eligibility: await makeEligibility(),
  }), { kind: "transaction_aborted" });
  assert.equal(fixture.orders.get(orderId)?.status, "PENDING");
  assert.equal(fixture.trades().length, 0);
  assert.equal(fixture.idempotencyRecord().status, "in_progress");
  assert.equal(fixture.notificationEvents().length, 0);
});

test("transaction failures and unknown commit outcomes remain fail-closed", async () => {
  const fixture = createFixture({ transactionError: new MongoTransactionError("transaction_commit_unknown") });
  assert.deepEqual(await fixture.service.createPendingOrder({
    userId: USER_ID, request: REQUEST.request, claim: fixture.claim,
  }), { kind: "transaction_commit_unknown" });
  assert.equal(fixture.orders.size, 0);
});

test("unknown order IDs and malformed user identity are rejected before persistence", async () => {
  const fixture = createFixture();
  assert.deepEqual(await fixture.service.rejectPendingOrder({
    userId: " ", orderId: "not-an-id", rejectionCode: "unknown",
  }), { kind: "invalid_input" });
  assert.equal(fixture.orders.size, 0);
});
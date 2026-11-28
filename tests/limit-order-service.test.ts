import assert from "node:assert/strict";
import test from "node:test";
import { Types, type ClientSession } from "mongoose";
import type { OrderDocument } from "../server/src/models/order.model.ts";
import type { OrderIdempotencyRecord } from "../server/src/models/order-idempotency.model.ts";
import { createOrderRequestFingerprint, isValidIdempotencyKey } from "../server/src/domain/order-idempotency.ts";
import { validateSellAvailability } from "../server/src/domain/position-rules.ts";
import { MongoTransactionError } from "../server/src/services/mongo-transaction.service.ts";
import {
  createLimitOrderService,
  type LimitOrderOperationResult,
} from "../server/src/services/limit-order.service.ts";
import type { IdempotencyClaim, IdempotencyClaimResult } from "../server/src/services/order-idempotency.service.ts";
import type { NotificationEvent } from "../server/src/domain/notifications.ts";

const USER_A = "authenticated-user-a";
const USER_B = "authenticated-user-b";
const SESSION = { inTransaction: () => true } as unknown as ClientSession;
const NOW = new Date("2026-11-27T12:00:00.000Z");
const KEY_A = "limit-order-request-0001";

type MemoryOrder = OrderDocument & { _id: Types.ObjectId };
type MemoryIdempotency = { value: OrderIdempotencyRecord; claim: IdempotencyClaim };
type PositionRow = { quantity: number; reservedQuantity: number };

function cloneOrder(order: MemoryOrder): MemoryOrder {
  return {
    ...order,
    createdAt: new Date(order.createdAt),
    updatedAt: new Date(order.updatedAt),
    ...(order.expiresAt ? { expiresAt: new Date(order.expiresAt) } : {}),
    ...(order.cancelledAt ? { cancelledAt: new Date(order.cancelledAt) } : {}),
    ...(order.expiredAt ? { expiredAt: new Date(order.expiredAt) } : {}),
  };
}

function cloneIdempotency(record: MemoryIdempotency): MemoryIdempotency {
  return {
    claim: { ...record.claim },
    value: {
      ...record.value,
      finalizedAt: record.value.finalizedAt ? new Date(record.value.finalizedAt) : null,
      createdAt: record.value.createdAt ? new Date(record.value.createdAt) : null,
      updatedAt: record.value.updatedAt ? new Date(record.value.updatedAt) : null,
    },
  };
}

function createFixture(options: {
  cashPaise?: number;
  positions?: Record<string, PositionRow>;
  failCreate?: boolean;
  failNotification?: boolean;
} = {}) {
  let now = new Date(NOW);
  let availableCashPaise = options.cashPaise ?? 100_000;
  let reservedCashPaise = 0;
  let failCreate = options.failCreate ?? false;
  let transactionError: MongoTransactionError | null = null;
  let unknownOutcome: "commit" | "rollback" | null = null;
  let nextRecordId = 1;
  let nextAttemptToken = 1;
  let transactionCalls = 0;
  let transactionTail = Promise.resolve();
  const orders = new Map<string, MemoryOrder>();
  const idempotency = new Map<string, MemoryIdempotency>();
  const positions = new Map(Object.entries(options.positions ?? {}));
  let notificationEvents: NotificationEvent[] = [];

  function idempotencyIdentity(userId: string, key: string): string {
    return `${userId}\u0000${key}`;
  }

  function orderIdentity(userId: string, exchange: string, symbol: string): string {
    return `${userId}|${exchange}|${symbol}`;
  }

  async function withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const previous = transactionTail;
    let releaseCurrent!: () => void;
    transactionTail = new Promise<void>((resolve) => { releaseCurrent = resolve; });
    await previous;
    transactionCalls += 1;
    if (transactionError) {
      releaseCurrent();
      throw transactionError;
    }
    const cashBefore = { availableCashPaise, reservedCashPaise };
    const positionsBefore = new Map([...positions].map(([key, value]) => [key, { ...value }]));
    const ordersBefore = new Map([...orders].map(([key, value]) => [key, cloneOrder(value)]));
    const idempotencyBefore = new Map([...idempotency].map(([key, value]) => [key, cloneIdempotency(value)]));
    const notificationsBefore = [...notificationEvents];
    const outcome = unknownOutcome;
    unknownOutcome = null;
    try {
      const result = await work(SESSION);
      if (outcome === "commit") throw new MongoTransactionError("transaction_commit_unknown");
      if (outcome === "rollback") throw new MongoTransactionError("transaction_commit_unknown");
      return result;
    } catch (error) {
      if (outcome !== "commit") {
        availableCashPaise = cashBefore.availableCashPaise;
        reservedCashPaise = cashBefore.reservedCashPaise;
        positions.clear();
        positionsBefore.forEach((value, key) => positions.set(key, value));
        orders.clear();
        ordersBefore.forEach((value, key) => orders.set(key, value));
        idempotency.clear();
        idempotencyBefore.forEach((value, key) => idempotency.set(key, value));
        notificationEvents = notificationsBefore;
      }
      if (outcome === "rollback") throw new MongoTransactionError("transaction_commit_unknown");
      if (error instanceof MongoTransactionError) throw error;
      throw new MongoTransactionError("transaction_aborted");
    } finally {
      releaseCurrent();
    }
  }

  const service = createLimitOrderService({
    ensureOrderIndexes: async () => undefined,
    ensureIdempotencyIndexes: async () => undefined,
    ensureNotificationIndexes: async () => undefined,
    persistNotification: async (event, _session) => {
      notificationEvents.push(event);
      if (options.failNotification) throw new Error("notification persistence failed");
    },
    prepareReservations: async () => undefined,
    withTransaction,
    initializePortfolio: async () => undefined,
    claimIdempotency: async (userId, key, request): Promise<IdempotencyClaimResult> => {
      if (!isValidIdempotencyKey(key)) return { kind: "invalid_idempotency_key" };
      const requestFingerprint = createOrderRequestFingerprint(userId, request);
      const identity = idempotencyIdentity(userId, key);
      const existing = idempotency.get(identity);
      if (existing) {
        if (existing.value.requestFingerprint !== requestFingerprint) return { kind: "idempotency_conflict", source: "existing_record" };
        if (existing.value.status === "in_progress" || existing.value.status === "uncertain") {
          if (existing.value.status === "in_progress" && existing.value.leaseExpiresAt && existing.value.leaseExpiresAt <= now) {
            const attemptToken = (nextAttemptToken++).toString(16).padStart(32, "0");
            const claim = { ...existing.claim, attemptToken };
            const leaseExpiresAt = new Date(now.getTime() + 60_000);
            existing.claim = claim;
            existing.value = { ...existing.value, attemptToken, leaseExpiresAt, updatedAt: new Date(now) };
            return { kind: "claimed", claim };
          }
          return { kind: "in_progress", source: "existing_record" };
        }
        if (existing.value.status === "completed") {
          return { kind: "completed_result_replay", source: "existing_record", resultReference: existing.value.resultReference! };
        }
        return { kind: "rejected_result_replay", source: "existing_record", rejectionCode: existing.value.rejectionCode! };
      }
      const claim: IdempotencyClaim = {
        recordId: (nextRecordId++).toString(16).padStart(24, "0"),
        userId,
        idempotencyKey: key,
        requestFingerprint,
        attemptToken: (nextAttemptToken++).toString(16).padStart(32, "0"),
      };
      const createdAt = new Date(now);
      idempotency.set(identity, {
        claim,
        value: {
          ...claim,
          status: "in_progress",
          leaseExpiresAt: new Date(now.getTime() + 60_000),
          finalizedAt: null,
          createdAt,
          updatedAt: createdAt,
        },
      });
      return { kind: "claimed", claim };
    },
    startClaimHeartbeat: () => () => undefined,
    makeClaimRetryable: async (claim) => {
      const record = idempotency.get(idempotencyIdentity(claim.userId, claim.idempotencyKey));
      if (!record || record.value.status !== "in_progress" || record.value.attemptToken !== claim.attemptToken) {
        return { kind: "state_conflict" };
      }
      record.value = { ...record.value, leaseExpiresAt: new Date(now), updatedAt: new Date(now) };
      return { kind: "finalized" };
    },
    markClaimUncertain: async (claim) => {
      const record = idempotency.get(idempotencyIdentity(claim.userId, claim.idempotencyKey));
      if (!record || record.value.status !== "in_progress" || record.value.attemptToken !== claim.attemptToken) {
        return { kind: "state_conflict" };
      }
      record.value = { ...record.value, status: "uncertain", leaseExpiresAt: null, updatedAt: new Date(now) };
      return { kind: "finalized" };
    },
    findIdempotencyByIdentity: async (userId, key) => idempotency.get(idempotencyIdentity(userId, key))?.value ?? null,
    markCompleted: async (claim, reference) => {
      const identity = idempotencyIdentity(claim.userId, claim.idempotencyKey);
      const record = idempotency.get(identity);
      if (!record || record.value.status !== "in_progress" || record.value.requestFingerprint !== claim.requestFingerprint ||
        record.value.attemptToken !== claim.attemptToken) {
        return { kind: "state_conflict" };
      }
      const at = new Date(now);
      record.value = { ...record.value, status: "completed", resultReference: reference, finalizedAt: at, updatedAt: at };
      return { kind: "finalized" };
    },
    markRejected: async (claim, code) => {
      const identity = idempotencyIdentity(claim.userId, claim.idempotencyKey);
      const record = idempotency.get(identity);
      if (!record || record.value.status !== "in_progress" || record.value.requestFingerprint !== claim.requestFingerprint ||
        record.value.attemptToken !== claim.attemptToken) {
        return { kind: "state_conflict" };
      }
      const at = new Date(now);
      record.value = { ...record.value, status: "rejected", rejectionCode: code, finalizedAt: at, updatedAt: at };
      return { kind: "finalized" };
    },
    createOrder: async (fields, _session) => {
      if (failCreate) throw new Error("injected create failure");
      const at = new Date(now);
      const order = {
        ...fields,
        _id: fields._id ?? new Types.ObjectId(),
        createdAt: at,
        updatedAt: at,
      } as unknown as MemoryOrder;
      orders.set(order._id.toString(), order);
      return order;
    },
    findOrder: async (orderId, userId) => {
      const order = orders.get(orderId);
      return order?.userId === userId ? order : null;
    },
    findOrderForIdempotency: async (userId, recordId) =>
      [...orders.values()].find((order) => order.userId === userId && order.idempotencyRecordId?.toString() === recordId) ?? null,
    listOrders: async (userId) => [...orders.values()].filter((order) => order.userId === userId),
    findExpiredOrders: async (userId, at, query) => [...orders.values()].filter((order) =>
      order.userId === userId && (order.orderType === "LIMIT" || order.orderType === "STOP_LOSS") && order.status === "PENDING" &&
      order.expiresAt instanceof Date && order.expiresAt.getTime() <= at.getTime() &&
      (query?.orderId === undefined || order._id.toString() === query.orderId)),
    transitionPending: async (orderId, userId, status, at) => {
      const order = orders.get(orderId);
      if (!order || order.userId !== userId || order.status !== "PENDING") return false;
      const updated = {
        ...order,
        status,
        updatedAt: new Date(at),
        ...(status === "CANCELLED" ? { cancelledAt: new Date(at) } : { expiredAt: new Date(at) }),
      } as MemoryOrder;
      orders.set(orderId, updated);
      return true;
    },
    transitionInactiveBracketChildren: async (input) => {
      const children = [input.takeProfitOrderId, input.stopLossOrderId].map((id) => orders.get(id.toString()));
      if (children.some((order) =>
        !order || order.userId !== input.userId || order.status !== "PENDING" || order.filledQuantity !== 0 ||
        order.bracketId?.toString() !== input.bracketId.toString() ||
        order.bracketParentOrderId?.toString() !== input.parentOrderId || order.bracketActive !== false
      )) return false;
      for (const child of children) {
        if (!child) return false;
        orders.set(child._id.toString(), {
          ...child,
          status: input.status,
          updatedAt: new Date(input.at),
          ...(input.status === "CANCELLED" ? { cancelledAt: new Date(input.at) } : { expiredAt: new Date(input.at) }),
        } as MemoryOrder);
      }
      return true;
    },
    reserveCash: async (_userId, amountPaise) => {
      if (availableCashPaise < amountPaise || reservedCashPaise + amountPaise > Number.MAX_SAFE_INTEGER) {
        return { kind: "insufficient_or_missing_portfolio" };
      }
      availableCashPaise -= amountPaise;
      reservedCashPaise += amountPaise;
      return { kind: "updated" };
    },
    releaseCash: async (_userId, amountPaise) => {
      if (reservedCashPaise < amountPaise || availableCashPaise + amountPaise > Number.MAX_SAFE_INTEGER) {
        return { kind: "insufficient_or_missing_portfolio" };
      }
      reservedCashPaise -= amountPaise;
      availableCashPaise += amountPaise;
      return { kind: "updated" };
    },
    reserveShares: async (input) => {
      const position = positions.get(orderIdentity(input.userId, input.exchange, input.symbol));
      if (!position || input.quantity > position.quantity - position.reservedQuantity) return { kind: "insufficient_quantity" };
      position.reservedQuantity += input.quantity;
      return { kind: "updated" };
    },
    releaseShares: async (input) => {
      const position = positions.get(orderIdentity(input.userId, input.exchange, input.symbol));
      if (!position || position.reservedQuantity < input.quantity) return { kind: "invalid_position_state" };
      position.reservedQuantity -= input.quantity;
      return { kind: "updated" };
    },
    now: () => new Date(now),
  });

  return {
    service,
    orders,
    positions,
    idempotency,
    notificationEvents: () => notificationEvents,
    getCash: () => ({ availableCashPaise, reservedCashPaise }),
    getTransactionCalls: () => transactionCalls,
    setNow(value: Date) { now = new Date(value); },
    setFailCreate(value: boolean) { failCreate = value; },
    setTransactionError(value: MongoTransactionError | null) { transactionError = value; },
    setUnknownOutcome(value: "commit" | "rollback") { unknownOutcome = value; },
  };
}

function buyRequest(overrides: Record<string, unknown> = {}) {
  return {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 2,
    limitPricePaise: 250,
    ...overrides,
  };
}

function stopLossRequest(overrides: Record<string, unknown> = {}) {
  return {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "SELL",
    orderType: "STOP_LOSS",
    quantity: 2,
    stopPricePaise: 250,
    ...overrides,
  };
}

function bracketRequest(overrides: Record<string, unknown> = {}) {
  return {
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "BRACKET",
    quantity: 2,
    entryLimitPricePaise: 25_000,
    takeProfitPricePaise: 27_000,
    stopPricePaise: 23_000,
    ...overrides,
  };
}


test("BUY limit reserves maximum cash once and replays the same idempotent order", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  const first = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  const duplicate = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(first.kind, "created");
  assert.equal(duplicate.kind, "replayed");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 9_500, reservedCashPaise: 500 });
  assert.equal(fixture.orders.size, 1);
});

test("BUY bracket creates linked inactive children atomically and reserves cash only for its entry", async () => {
  const fixture = createFixture({ cashPaise: 100_000 });
  const request = bracketRequest();
  const first = await fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request });
  assert.equal(first.kind, "bracket_created");
  if (first.kind !== "bracket_created") return;
  const { entryOrder, takeProfitOrder, stopLossOrder, bracketId } = first.bracket;
  assert.equal(fixture.orders.size, 3);
  assert.equal(entryOrder.bracketId?.toString(), bracketId);
  assert.equal(entryOrder.bracketRole, "ENTRY");
  assert.equal(entryOrder.bracketTakeProfitOrderId?.toString(), takeProfitOrder._id.toString());
  assert.equal(entryOrder.bracketStopLossOrderId?.toString(), stopLossOrder._id.toString());
  assert.equal(takeProfitOrder.bracketParentOrderId?.toString(), entryOrder._id.toString());
  assert.equal(stopLossOrder.bracketParentOrderId?.toString(), entryOrder._id.toString());
  assert.equal(takeProfitOrder.bracketOcoPeerOrderId?.toString(), stopLossOrder._id.toString());
  assert.equal(stopLossOrder.bracketOcoPeerOrderId?.toString(), takeProfitOrder._id.toString());
  assert.equal(takeProfitOrder.bracketActive, false);
  assert.equal(stopLossOrder.bracketActive, false);
  assert.equal(takeProfitOrder.status, "PENDING");
  assert.equal(stopLossOrder.status, "PENDING");
  assert.equal(takeProfitOrder.expiresAt, undefined);
  assert.equal(stopLossOrder.expiresAt, undefined);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 50_000, reservedCashPaise: 50_000 });

  const replay = await fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request });
  assert.equal(replay.kind, "bracket_replayed");
  assert.equal(fixture.orders.size, 3);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 50_000, reservedCashPaise: 50_000 });
  assert.equal((await fixture.service.getBracket(USER_A, bracketId)).kind, "bracket_found");
  assert.equal((await fixture.service.getBracket(USER_B, bracketId)).kind, "not_found");
});

test("bracket creation rejects unsupported SELL entries and malformed price relationships", async () => {
  const fixture = createFixture();
  assert.equal((await fixture.service.createBracket({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: bracketRequest({ side: "SELL" }),
  })).kind, "invalid_request");
  assert.equal((await fixture.service.createBracket({
    userId: USER_A,
    idempotencyKey: "limit-order-request-0002",
    request: bracketRequest({ takeProfitPricePaise: 25_000 }),
  })).kind, "invalid_request");
  assert.equal(fixture.orders.size, 0);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
});

test("insufficient cash and failed bracket creation never retain reservations or orphaned child orders", async () => {
  const insufficient = createFixture({ cashPaise: 49_999 });
  assert.deepEqual(await insufficient.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request: bracketRequest() }), {
    kind: "rejected", reason: "insufficient_virtual_cash",
  });
  assert.equal(insufficient.orders.size, 0);
  assert.deepEqual(insufficient.getCash(), { availableCashPaise: 49_999, reservedCashPaise: 0 });

  const failed = createFixture({ cashPaise: 100_000, failCreate: true });
  assert.deepEqual(await failed.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request: bracketRequest() }), {
    kind: "transaction_aborted",
  });
  assert.equal(failed.orders.size, 0);
  assert.deepEqual(failed.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
  failed.setFailCreate(false);
  assert.equal((await failed.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request: bracketRequest() })).kind, "bracket_created");
  assert.equal(failed.orders.size, 3);
});

test("bracket idempotency conflicts on changed terms and concurrent retries do not duplicate reservations", async () => {
  const fixture = createFixture({ cashPaise: 100_000 });
  const request = bracketRequest();
  const concurrent = await Promise.all([
    fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request }),
    fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request }),
  ]);
  assert.equal(concurrent.filter((result) => result.kind === "bracket_created").length, 1);
  assert.ok(concurrent.some((result) => result.kind === "in_progress" || result.kind === "bracket_replayed"));
  assert.equal(fixture.orders.size, 3);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 50_000, reservedCashPaise: 50_000 });
  assert.deepEqual(await fixture.service.createBracket({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: bracketRequest({ takeProfitPricePaise: 27_100 }),
  }), { kind: "idempotency_conflict" });
  assert.equal(fixture.orders.size, 3);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 50_000, reservedCashPaise: 50_000 });
});

test("bracket known abort rolls back and safely retries; uncertain commit remains fail-closed", async () => {
  const fixture = createFixture({ cashPaise: 100_000 });
  const request = bracketRequest();
  fixture.setTransactionError(new MongoTransactionError("transaction_aborted"));
  assert.deepEqual(await fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request }), {
    kind: "transaction_aborted",
  });
  assert.equal(fixture.orders.size, 0);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
  fixture.setTransactionError(null);
  assert.equal((await fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request })).kind, "bracket_created");

  const uncertain = createFixture({ cashPaise: 100_000 });
  uncertain.setUnknownOutcome("rollback");
  assert.equal((await uncertain.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request })).kind, "transaction_commit_unknown");
  const calls = uncertain.getTransactionCalls();
  assert.equal((await uncertain.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request })).kind, "in_progress");
  assert.equal(uncertain.getTransactionCalls(), calls);
  assert.equal(uncertain.orders.size, 0);
  assert.deepEqual(uncertain.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });

  const committed = createFixture({ cashPaise: 100_000 });
  committed.setUnknownOutcome("commit");
  assert.equal((await committed.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request })).kind, "transaction_commit_unknown");
  assert.equal((await committed.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request })).kind, "bracket_replayed");
  assert.equal(committed.orders.size, 3);
  assert.deepEqual(committed.getCash(), { availableCashPaise: 50_000, reservedCashPaise: 50_000 });
});

test("cancelling a bracket parent terminates both inactive children and releases its cash once", async () => {
  const fixture = createFixture({ cashPaise: 100_000 });
  const created = await fixture.service.createBracket({ userId: USER_A, idempotencyKey: KEY_A, request: bracketRequest() });
  assert.equal(created.kind, "bracket_created");
  if (created.kind !== "bracket_created") return;
  const first = await fixture.service.cancel(USER_A, created.bracket.entryOrder._id.toString());
  const second = await fixture.service.cancel(USER_A, created.bracket.entryOrder._id.toString());
  assert.equal(first.kind, "cancelled");
  assert.equal(second.kind, "cancelled");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
  assert.equal(fixture.orders.get(created.bracket.takeProfitOrder._id.toString())?.status, "CANCELLED");
  assert.equal(fixture.orders.get(created.bracket.stopLossOrder._id.toString())?.status, "CANCELLED");
  assert.equal((await fixture.service.cancel(USER_A, created.bracket.takeProfitOrder._id.toString())).kind, "not_cancellable");
  assert.equal(fixture.notificationEvents().filter((event) => event.eventType === "ORDER_PLACED").length, 1);
  assert.equal(fixture.notificationEvents().filter((event) => event.eventType === "ORDER_CANCELLED").length, 1);
});

test("expiring a bracket parent atomically expires inactive children and releases cash once", async () => {
  const fixture = createFixture({ cashPaise: 100_000 });
  const expiresAt = new Date(NOW.getTime() + 60_000);
  const created = await fixture.service.createBracket({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: bracketRequest({ expiresAt: expiresAt.toISOString() }),
  });
  assert.equal(created.kind, "bracket_created");
  if (created.kind !== "bracket_created") return;
  fixture.setNow(new Date(expiresAt.getTime() + 1));
  assert.equal((await fixture.service.list(USER_A)).kind, "listed");
  assert.equal(fixture.orders.get(created.bracket.entryOrder._id.toString())?.status, "EXPIRED");
  assert.equal(fixture.orders.get(created.bracket.takeProfitOrder._id.toString())?.status, "EXPIRED");
  assert.equal(fixture.orders.get(created.bracket.stopLossOrder._id.toString())?.status, "EXPIRED");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
  assert.equal((await fixture.service.list(USER_A)).kind, "listed");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
  assert.equal(fixture.notificationEvents().filter((event) => event.eventType === "ORDER_EXPIRED").length, 1);
});

test("placement, cancellation, and expiry notifications follow distinct persisted limit-order events", async () => {
  const fixture = createFixture();
  const placed = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(placed.kind, "created");
  if (placed.kind !== "created") return;
  assert.equal(fixture.notificationEvents().length, 1);
  assert.equal(fixture.notificationEvents()[0]?.eventType, "ORDER_PLACED");
  assert.equal((await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() })).kind, "replayed");
  assert.equal(fixture.notificationEvents().length, 1);
  assert.equal((await fixture.service.cancel(USER_A, placed.order._id.toString())).kind, "cancelled");
  assert.equal(fixture.notificationEvents()[1]?.eventType, "ORDER_CANCELLED");

  const expiryFixture = createFixture();
  const expiresAt = new Date(NOW.getTime() + 60_000);
  const expiring = await expiryFixture.service.create({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: buyRequest({ expiresAt: expiresAt.toISOString() }),
  });
  assert.equal(expiring.kind, "created");
  expiryFixture.setNow(new Date(expiresAt.getTime() + 1));
  assert.deepEqual(await expiryFixture.service.refreshExpiredOrders(USER_A), { kind: "processed" });
  assert.deepEqual(expiryFixture.notificationEvents().map((event) => event.eventType), ["ORDER_PLACED", "ORDER_EXPIRED"]);
});

test("notification write failure aborts the source order transaction and does not leave a notification", async () => {
  const fixture = createFixture({ failNotification: true });
  const result = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(result.kind, "transaction_aborted");
  assert.equal(fixture.orders.size, 0);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
  assert.equal(fixture.notificationEvents().length, 0);
});

test("competing BUY orders cannot reserve the same virtual cash", async () => {
  const fixture = createFixture({ cashPaise: 1_000 });
  const results = await Promise.all([
    fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest({ quantity: 4, limitPricePaise: 200 }) }),
    fixture.service.create({ userId: USER_A, idempotencyKey: "limit-order-request-0002", request: buyRequest({ quantity: 2, limitPricePaise: 200 }) }),
  ]);
  assert.equal(results.filter((result) => result.kind === "created").length, 1);
  assert.equal(results.filter((result) => result.kind === "rejected").length, 1);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 200, reservedCashPaise: 800 });
});

test("SELL limits reserve available shares and block competing orders and market sales", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const request = buyRequest({ side: "SELL", quantity: 4 });
  const first = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request });
  const competing = await fixture.service.create({ userId: USER_A, idempotencyKey: "limit-order-request-0002", request });
  assert.equal(first.kind, "created");
  assert.deepEqual(competing, { kind: "rejected", reason: "insufficient_position_quantity" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 4);
  const position = { userId: USER_A, exchange: "NSE", symbol: "RELIANCE", quantity: 5, reservedQuantity: 4 };
  assert.equal(validateSellAvailability({ userId: USER_A, exchange: "NSE", symbol: "RELIANCE", sellQuantity: 1, position }).success, true);
  assert.deepEqual(validateSellAvailability({ userId: USER_A, exchange: "NSE", symbol: "RELIANCE", sellQuantity: 2, position }), {
    success: false,
    error: "insufficient_position_quantity",
  });
});

test("an expired BUY reservation is released before a new limit order checks available cash", async () => {
  const fixture = createFixture({ cashPaise: 500 });
  const expiringRequest = buyRequest({ expiresAt: "2026-11-28T12:00:00.000Z" });
  const first = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: expiringRequest });
  assert.equal(first.kind, "created");
  fixture.setNow(new Date("2026-11-29T12:00:00.000Z"));

  const second = await fixture.service.create({
    userId: USER_A,
    idempotencyKey: "limit-order-request-0002",
    request: buyRequest(),
  });

  assert.equal(second.kind, "created");
  assert.equal(first.kind === "created" && fixture.orders.get(first.order._id.toString())?.status, "EXPIRED");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 0, reservedCashPaise: 500 });
});

test("an expired SELL reservation is released before a new limit order checks available shares", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const expiringRequest = buyRequest({ side: "SELL", quantity: 5, expiresAt: "2026-11-28T12:00:00.000Z" });
  const first = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: expiringRequest });
  assert.equal(first.kind, "created");
  fixture.setNow(new Date("2026-11-29T12:00:00.000Z"));

  const second = await fixture.service.create({
    userId: USER_A,
    idempotencyKey: "limit-order-request-0002",
    request: buyRequest({ side: "SELL", quantity: 5 }),
  });

  assert.equal(second.kind, "created");
  assert.equal(first.kind === "created" && fixture.orders.get(first.order._id.toString())?.status, "EXPIRED");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 5);
});

test("cancellation is owner-scoped, terminal-safe, and releases BUY cash once", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  const created = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  const foreignCancel = await fixture.service.cancel(USER_B, created.order._id.toString());
  assert.deepEqual(foreignCancel, { kind: "not_found" });
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 9_500, reservedCashPaise: 500 });
  const cancelled = await fixture.service.cancel(USER_A, created.order._id.toString());
  assert.equal(cancelled.kind, "cancelled");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
  assert.deepEqual(await fixture.service.cancel(USER_A, created.order._id.toString()), { kind: "not_cancellable" });
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
});

test("order retrieval and listing never expose another user's order", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  const created = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  assert.deepEqual(await fixture.service.get(USER_B, created.order._id.toString()), { kind: "not_found" });
  const otherList = await fixture.service.list(USER_B);
  const ownerList = await fixture.service.list(USER_A);
  assert.deepEqual(otherList, { kind: "listed", orders: [] });
  assert.equal(ownerList.kind, "listed");
  assert.equal(ownerList.kind === "listed" && ownerList.orders.length, 1);
});

test("expired orders release their reservation transactionally when listed", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  const request = buyRequest({ expiresAt: "2026-11-28T12:00:00.000Z" });
  const created = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request });
  assert.equal(created.kind, "created");
  fixture.setNow(new Date("2026-11-29T12:00:00.000Z"));
  const listed = await fixture.service.list(USER_A);
  assert.equal(listed.kind, "listed");
  assert.equal(listed.kind === "listed" && listed.orders[0]?.status, "EXPIRED");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
});

test("expiry is rejected for a new request but a prior order can be replayed after its expiry", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  const request = buyRequest({ expiresAt: "2026-11-28T12:00:00.000Z" });
  const created = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request });
  assert.equal(created.kind, "created");
  fixture.setNow(new Date("2026-11-29T12:00:00.000Z"));
  const replay = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request });
  const newExpiredRequest = await fixture.service.create({
    userId: USER_A,
    idempotencyKey: "limit-order-request-0002",
    request,
  });
  assert.equal(replay.kind, "replayed");
  assert.deepEqual(newExpiredRequest, { kind: "rejected", reason: "expiry_not_future" });
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 9_500, reservedCashPaise: 500 });
  assert.equal(fixture.orders.size, 1);
});

test("known creation rollback releases only its own claim for a legitimate retry", async () => {
  const fixture = createFixture({ cashPaise: 10_000, failCreate: true });
  const result = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(result.kind, "transaction_aborted");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
  assert.equal(fixture.orders.size, 0);
  assert.equal(fixture.idempotency.get(`${USER_A}\u0000${KEY_A}`)?.value.status, "in_progress");
  fixture.setFailCreate(false);
  const retry = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(retry.kind, "created");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 9_500, reservedCashPaise: 500 });
});

test("unsupported transactions leave no financial writes and allow a safe retry", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  fixture.setTransactionError(new MongoTransactionError("transaction_unsupported"));
  const unsupported = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.deepEqual(unsupported, { kind: "transaction_unsupported" });
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
  fixture.setTransactionError(null);
  const retry = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(retry.kind, "created");
  assert.equal(fixture.orders.size, 1);
});

test("unknown rollback outcome is not automatically replayed or financially repeated", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  fixture.setUnknownOutcome("rollback");
  const first = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  const callsAfterUnknown = fixture.getTransactionCalls();
  const retry = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(first.kind, "transaction_commit_unknown");
  assert.equal(retry.kind, "in_progress");
  assert.equal(fixture.getTransactionCalls(), callsAfterUnknown);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
});

test("unknown committed outcome is reconciled by idempotency replay without second reservation", async () => {
  const fixture = createFixture({ cashPaise: 10_000 });
  fixture.setUnknownOutcome("commit");
  const first = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  const retry = await fixture.service.create({ userId: USER_A, idempotencyKey: KEY_A, request: buyRequest() });
  assert.equal(first.kind, "transaction_commit_unknown");
  assert.equal(retry.kind, "replayed");
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 9_500, reservedCashPaise: 500 });
  assert.equal(fixture.orders.size, 1);
});

test("malformed IDs and unauthenticated owners are rejected before database access", async () => {
  const fixture = createFixture();
  assert.deepEqual(await fixture.service.list(""), { kind: "invalid_user" });
  assert.deepEqual(await fixture.service.get(USER_A, "not-an-object-id"), { kind: "invalid_request" });
  assert.equal(fixture.getTransactionCalls(), 0);
});

test("SELL stop-loss reserves shares once, remains pending, and blocks competing reservations", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({
    cashPaise: 10_000,
    positions: { [identity]: { quantity: 5, reservedQuantity: 0 } },
  });
  const request = stopLossRequest({ quantity: 3 });
  const first = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request });
  const replay = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request });
  const competing = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: "limit-order-request-0002",
    request: stopLossRequest({ quantity: 3 }),
  });

  assert.equal(first.kind, "created");
  assert.equal(first.kind === "created" && first.order.orderType, "STOP_LOSS");
  assert.equal(first.kind === "created" && first.order.status, "PENDING");
  assert.equal(first.kind === "created" && first.order.filledQuantity, 0);
  assert.equal(first.kind === "created" && first.order.stopPricePaise, 250);
  assert.equal(replay.kind, "replayed");
  assert.deepEqual(competing, { kind: "rejected", reason: "insufficient_position_quantity" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 3);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 10_000, reservedCashPaise: 0 });
  assert.equal(fixture.orders.size, 1);
  assert.deepEqual(fixture.notificationEvents().map((event) => event.eventType), ["ORDER_PLACED"]);
});

test("concurrent stop-loss retries with the same key never reserve shares twice", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const request = stopLossRequest({ quantity: 3 });
  const results = await Promise.all([
    fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request }),
    fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request }),
  ]);
  const retry = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request });

  assert.equal(results.filter((result) => result.kind === "created").length, 1);
  assert.ok(results.some((result) => result.kind === "in_progress" || result.kind === "replayed"));
  assert.equal(retry.kind, "replayed");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 3);
  assert.equal(fixture.orders.size, 1);
});

test("stop-loss idempotency rejects reusing a key with a different threshold", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const created = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  const conflict = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: stopLossRequest({ stopPricePaise: 24_900 }),
  });

  assert.equal(created.kind, "created");
  assert.deepEqual(conflict, { kind: "idempotency_conflict" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 2);
  assert.equal(fixture.orders.size, 1);
});

test("pre-existing reserved shares reduce stop-loss availability without going negative", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 2 } } });
  const result = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: stopLossRequest({ quantity: 4 }),
  });

  assert.deepEqual(result, { kind: "rejected", reason: "insufficient_position_quantity" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 2);
  assert.equal(fixture.positions.get(identity)?.reservedQuantity! <= fixture.positions.get(identity)!.quantity, true);
  assert.equal(fixture.orders.size, 0);
});

test("known stop-loss transaction abort and failed order creation roll back shares for safe retry", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  fixture.setTransactionError(new MongoTransactionError("transaction_aborted"));
  const aborted = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  assert.deepEqual(aborted, { kind: "transaction_aborted" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 0);
  assert.equal(fixture.orders.size, 0);

  fixture.setTransactionError(null);
  fixture.setFailCreate(true);
  const failedCreate = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  assert.deepEqual(failedCreate, { kind: "transaction_aborted" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 0);
  assert.equal(fixture.orders.size, 0);

  fixture.setFailCreate(false);
  const retry = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  assert.equal(retry.kind, "created");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 2);
  assert.equal(fixture.orders.size, 1);
});

test("stop-loss cancellation releases the reserved shares once and remains owner-scoped", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const created = await fixture.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;

  assert.deepEqual(await fixture.service.cancel(USER_B, created.order._id.toString()), { kind: "not_found" });
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 2);
  const cancelled = await fixture.service.cancel(USER_A, created.order._id.toString());
  assert.equal(cancelled.kind, "cancelled");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 0);
  const repeatedCancellation = await fixture.service.cancel(USER_A, created.order._id.toString());
  assert.equal(repeatedCancellation.kind, "cancelled");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 0);
  assert.deepEqual(fixture.notificationEvents().map((event) => event.eventType), ["ORDER_PLACED", "ORDER_CANCELLED"]);
});

test("stop-loss expiry releases its share reservation transactionally", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const created = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: stopLossRequest({ expiresAt: "2026-11-28T12:00:00.000Z" }),
  });
  assert.equal(created.kind, "created");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 2);
  fixture.setNow(new Date("2026-11-29T12:00:00.000Z"));

  const listed = await fixture.service.list(USER_A);
  assert.equal(listed.kind, "listed");
  assert.equal(listed.kind === "listed" && listed.orders[0]?.status, "EXPIRED");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 0);
  assert.deepEqual(fixture.notificationEvents().map((event) => event.eventType), ["ORDER_PLACED", "ORDER_EXPIRED"]);
});

test("concurrent stop-loss cancellation and expiry release reserved shares only once", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const fixture = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  const created = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: stopLossRequest({ expiresAt: "2026-11-28T12:00:00.000Z" }),
  });
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  fixture.setNow(new Date("2026-11-29T12:00:00.000Z"));

  const [cancelled, listed] = await Promise.all([
    fixture.service.cancel(USER_A, created.order._id.toString()),
    fixture.service.list(USER_A),
  ]);

  assert.equal(cancelled.kind, "expired");
  assert.equal(listed.kind, "listed");
  assert.equal(fixture.positions.get(identity)?.reservedQuantity, 0);
  assert.equal(fixture.orders.get(created.order._id.toString())?.status, "EXPIRED");
});

test("stop-loss unsupported BUY and insufficient shares fail without creating orders", async () => {
  const fixture = createFixture();
  const buy = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: KEY_A,
    request: stopLossRequest({ side: "BUY" }),
  });
  const sell = await fixture.service.createStopLoss({
    userId: USER_A,
    idempotencyKey: "limit-order-request-0002",
    request: stopLossRequest(),
  });
  assert.deepEqual(buy, { kind: "invalid_request" });
  assert.deepEqual(sell, { kind: "rejected", reason: "insufficient_position_quantity" });
  assert.equal(fixture.orders.size, 0);
  assert.deepEqual(fixture.getCash(), { availableCashPaise: 100_000, reservedCashPaise: 0 });
});

test("unknown stop-loss transaction outcomes are not replayed or double-reserved", async () => {
  const identity = `${USER_A}|NSE|RELIANCE`;
  const rollback = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  rollback.setUnknownOutcome("rollback");
  const unknownRollback = await rollback.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  const callsAfterRollback = rollback.getTransactionCalls();
  const rollbackRetry = await rollback.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  assert.equal(unknownRollback.kind, "transaction_commit_unknown");
  assert.equal(rollbackRetry.kind, "in_progress");
  assert.equal(rollback.getTransactionCalls(), callsAfterRollback);
  assert.equal(rollback.positions.get(identity)?.reservedQuantity, 0);
  assert.equal(rollback.notificationEvents().length, 0);

  const commit = createFixture({ positions: { [identity]: { quantity: 5, reservedQuantity: 0 } } });
  commit.setUnknownOutcome("commit");
  const unknownCommit = await commit.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  const commitRetry = await commit.service.createStopLoss({ userId: USER_A, idempotencyKey: KEY_A, request: stopLossRequest() });
  assert.equal(unknownCommit.kind, "transaction_commit_unknown");
  assert.equal(commitRetry.kind, "replayed");
  assert.equal(commit.positions.get(identity)?.reservedQuantity, 2);
  assert.equal(commit.orders.size, 1);
  assert.deepEqual(commit.notificationEvents().map((event) => event.eventType), ["ORDER_PLACED"]);
});

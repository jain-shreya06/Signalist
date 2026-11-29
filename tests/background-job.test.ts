import assert from "node:assert/strict";
import test from "node:test";
import type { MarketDataPriceEvent } from "../server/src/domain/market-data/market-data.types.ts";
import { evaluatePriceAlertEvent } from "../server/src/domain/price-alert.ts";
import { readBackgroundWorkerConfig } from "../server/src/config/background-worker.ts";
import { isValidBackgroundJobPayload } from "../server/src/models/background-job.model.ts";
import {
  createBackgroundJobPersistence,
  type BackgroundJobClaim,
} from "../server/src/services/background-job-persistence.service.ts";
import {
  BackgroundJobProcessingError,
  createBackgroundJobProcessor,
} from "../server/src/services/background-job-processor.service.ts";
import { createConditionalOrderExecutionService } from "../server/src/services/conditional-order-execution.service.ts";
import type { PriceAlert } from "../server/src/domain/price-alert.ts";

const NOW = new Date("2026-11-28T10:00:00.000Z");
const EVENT: MarketDataPriceEvent = {
  instrument: { exchange: "NSE", symbol: "RELIANCE" },
  currency: "INR",
  pricePaise: 250_000,
  providerAt: new Date(NOW.getTime() - 500),
  receivedAt: new Date(NOW.getTime() - 250),
  providerId: "verified-test-provider",
  dataMode: "realtime",
  eventId: "stream-event-1",
};

const ALERT: PriceAlert = {
  id: "507f1f77bcf86cd799439011",
  userId: "owner",
  instrument: { exchange: "NSE", symbol: "RELIANCE" },
  instrumentKey: "NSE:RELIANCE",
  condition: "ABOVE",
  thresholdPaise: 250_000,
  label: null,
  status: "ACTIVE",
  createdAt: new Date(NOW.getTime() - 1_000),
  updatedAt: new Date(NOW.getTime() - 1_000),
  triggeredAt: null,
  triggeredPricePaise: null,
};

const ORDER_ID = "507f1f77bcf86cd799439011";
const OTHER_ORDER_ID = "507f1f77bcf86cd799439012";

function orderEvaluationClaim(
  relatedOrderId = ORDER_ID,
  payload: unknown = { orderId: ORDER_ID, event: EVENT },
): BackgroundJobClaim {
  return {
    id: ORDER_ID,
    jobType: "ORDER_EVALUATION",
    payload: payload as BackgroundJobClaim["payload"],
    relatedOrderId,
    sourceEventId: EVENT.eventId,
    orderFanoutComplete: false,
    alertFanoutComplete: false,
    attemptCount: 1,
    maxAttempts: 8,
    workerId: "test-worker",
    claimToken: "test-claim",
    leaseExpiresAt: new Date(NOW.getTime() + 30_000),
    processingStartedAt: NOW,
    terminalizationOnly: false,
  };
}

test("queue payload validation binds typed jobs to validated normalized events", () => {
  assert.equal(isValidBackgroundJobPayload("ORDER_EXPIRY", { orderId: "507f1f77bcf86cd799439011" }), true);
  assert.equal(isValidBackgroundJobPayload("ORDER_EVALUATION", {
    orderId: "507f1f77bcf86cd799439011",
    event: EVENT,
  }), true);
  assert.equal(isValidBackgroundJobPayload("PRICE_ALERT_EVALUATION", {
    alertId: "507f1f77bcf86cd799439011",
    event: EVENT,
  }), true);
  assert.equal(isValidBackgroundJobPayload("MARKET_DATA_EVENT", { event: { ...EVENT, pricePaise: 0 } }), false);
  assert.equal(isValidBackgroundJobPayload("ORDER_EVALUATION", {
    orderId: "507f1f77bcf86cd799439011",
    event: EVENT,
    userId: "forged-owner",
  }), false);
  assert.equal(isValidBackgroundJobPayload("ORDER_EXPIRY", { orderId: "invalid-id" }), false);
});

test("worker configuration supplies bounded defaults and rejects unsafe values", () => {
  assert.deepEqual(readBackgroundWorkerConfig({}), {
    enabled: false,
    concurrency: 2,
    pollIntervalMs: 1_000,
    leaseMs: 30_000,
    maxAttempts: 8,
    retryBaseMs: 1_000,
    retryMaxMs: 60_000,
    maxEventFanout: 250,
    maxInstrumentSubscriptions: 50,
    maxUnresolvedJobs: 10_000,
    completedJobRetentionMs: 30 * 24 * 60 * 60 * 1_000,
  });
  assert.throws(() => readBackgroundWorkerConfig({ ORDER_QUEUE_CONCURRENCY: "0" }));
  assert.throws(() => readBackgroundWorkerConfig({ ORDER_QUEUE_WORKER_ENABLED: "yes" }));
  assert.throws(() => readBackgroundWorkerConfig({ ORDER_QUEUE_WORKER_ENABLED: "true" }));
  assert.equal(readBackgroundWorkerConfig({
    ORDER_QUEUE_WORKER_ENABLED: "true",
    MONGODB_TRANSACTIONS_ENABLED: "true",
  }).enabled, true);
  assert.throws(() => readBackgroundWorkerConfig({
    ORDER_QUEUE_RETRY_BASE_MS: "5000",
    ORDER_QUEUE_RETRY_MAX_MS: "1000",
  }));
  assert.throws(() => readBackgroundWorkerConfig({ ORDER_QUEUE_MAX_UNRESOLVED_JOBS: "99" }));
  assert.throws(() => readBackgroundWorkerConfig({ ORDER_QUEUE_COMPLETED_RETENTION_MS: "1000" }));
});

test("price-alert event evaluation uses only a fresh realtime price after alert creation", () => {
  assert.equal(evaluatePriceAlertEvent(ALERT, EVENT, NOW).kind, "condition_met");
  assert.equal(evaluatePriceAlertEvent(ALERT, { ...EVENT, dataMode: "delayed" }, NOW).kind, "not_eligible");
  assert.equal(evaluatePriceAlertEvent(ALERT, { ...EVENT, instrument: { exchange: "BSE", symbol: "RELIANCE" } }, NOW).kind, "instrument_mismatch");
  assert.equal(evaluatePriceAlertEvent(ALERT, {
    ...EVENT,
    providerAt: new Date(ALERT.createdAt.getTime() - 1),
  }, NOW).kind, "not_eligible");
  assert.equal(evaluatePriceAlertEvent(ALERT, {
    ...EVENT,
    providerAt: new Date(NOW.getTime() - 300_001),
    receivedAt: new Date(NOW.getTime() - 300_000),
  }, NOW).kind, "stale_observation");
});

test("invalid conditional-job references hold all referenced orders before dead-lettering", async () => {
  const heldOrderIds: string[] = [];
  let deadLettered = false;
  const processor = createBackgroundJobProcessor({
    queue: {
      deadLetterClaimInTransaction: async () => {
        deadLettered = true;
        return true;
      },
    } as never,
    limitOrderService: { processExpiryJob: async () => ({ kind: "processed" }) } as never,
    priceAlertService: { evaluateEvent: async () => ({ kind: "unavailable" }) } as never,
    priceAlertPersistence: { findActiveForInstrument: async () => [] } as never,
    processConditionalOrder: async () => ({ kind: "completed" }),
    orderLifecycle: {
      prepare: async () => undefined,
      markConditionalOrderForReconciliationInTransaction: async (orderId: string) => {
        heldOrderIds.push(orderId);
        return { kind: "reconciliation_required", orderId };
      },
    } as never,
    withTransaction: async (work) => work({} as never),
    maxEventFanout: 10,
    leaseMilliseconds: 30_000,
  });
  const claim = orderEvaluationClaim(OTHER_ORDER_ID, {
    orderId: ORDER_ID,
    event: { ...EVENT, pricePaise: 0 },
  });

  await assert.rejects(
    processor.process(claim),
    (error: unknown) => error instanceof BackgroundJobProcessingError &&
      error.classification === "invalid_job_payload" && !error.retryable,
  );
  assert.equal(await processor.terminalizeAndDeadLetter(
    claim,
    NOW,
    "invalid_job_payload",
    "Invalid persisted order-evaluation references.",
    1,
  ), true);
  assert.deepEqual(heldOrderIds, [OTHER_ORDER_ID, ORDER_ID]);
  assert.equal(deadLettered, true);
});

test("conditional execution ignores cached events that reuse an ID with different price evidence", async () => {
  let sessionChecks = 0;
  let orderReads = 0;
  let completedJobs = 0;
  const processor = createConditionalOrderExecutionService({
    findOrderById: async () => {
      orderReads += 1;
      return null;
    },
    withTransaction: async () => {
      throw new Error("The mismatched cache event must not start a transaction.");
    },
    orderLifecycle: { prepare: async () => undefined } as never,
    portfolio: {} as never,
    positions: {} as never,
    eligibility: {
      evaluateExchangeSession: async () => {
        sessionChecks += 1;
        return { eligible: false, reason: "session_unknown" };
      },
    },
    queue: {
      completeClaim: async () => {
        completedJobs += 1;
        return true;
      },
      renewClaimInTransaction: async () => true,
      completeClaimInTransaction: async () => true,
    },
    getCachedPriceSnapshot: async () => ({
      event: { ...EVENT, pricePaise: EVENT.pricePaise + 1 },
      freshness: "fresh",
    }),
    leaseMilliseconds: 30_000,
    clock: () => NOW,
  });

  assert.deepEqual(
    await processor.processClaimedOrderEvaluation(orderEvaluationClaim(), ORDER_ID, EVENT),
    { kind: "completed" },
  );
  assert.equal(sessionChecks, 0);
  assert.equal(orderReads, 0);
  assert.equal(completedJobs, 1);
});

test("completed-job cleanup only removes old expiry jobs for terminal orders", async () => {
  const terminalOrderId = "507f1f77bcf86cd799439021";
  const activeOrderId = "507f1f77bcf86cd799439022";
  const missingOrderId = "507f1f77bcf86cd799439023";
  const terminalExpiryJobId = "507f1f77bcf86cd799439031";
  const activeExpiryJobId = "507f1f77bcf86cd799439032";
  const missingOrderExpiryJobId = "507f1f77bcf86cd799439033";
  let queriedFilter: unknown;
  let deletedFilter: unknown;
  let lookedUpOrderIds: readonly string[] = [];

  const candidates = [
    { _id: terminalExpiryJobId, relatedOrderId: terminalOrderId },
    { _id: activeExpiryJobId, relatedOrderId: activeOrderId },
    { _id: missingOrderExpiryJobId, relatedOrderId: missingOrderId },
  ];
  const query = {
    select() {
      return this;
    },
    lean() {
      return this;
    },
    exec: async () => candidates,
  };
  const model = {
    find(filter: unknown) {
      queriedFilter = filter;
      return query;
    },
    deleteMany(filter: unknown) {
      deletedFilter = filter;
      return { exec: async () => ({ deletedCount: 1 }) };
    },
  };
  const queue = createBackgroundJobPersistence({
    maxAttempts: 8,
    model: model as never,
    createIndexes: async () => undefined,
    findTerminalOrderIds: async (orderIds) => {
      lookedUpOrderIds = orderIds;
      return [terminalOrderId];
    },
  });

  const removed = await queue.cleanupCompletedJobs(NOW);

  assert.equal(removed, 1);
  assert.deepEqual(queriedFilter, {
    jobType: "ORDER_EXPIRY",
    status: "COMPLETED",
    completedAt: { $lt: new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1_000) },
    relatedOrderId: { $exists: true },
  });
  assert.deepEqual(lookedUpOrderIds, [terminalOrderId, activeOrderId, missingOrderId]);
  assert.deepEqual(deletedFilter, {
    _id: { $in: [terminalExpiryJobId] },
    jobType: "ORDER_EXPIRY",
    status: "COMPLETED",
    completedAt: { $lt: new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1_000) },
  });
});
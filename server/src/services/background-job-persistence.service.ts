import { createHash, randomUUID } from "node:crypto";
import type { ClientSession, Model } from "mongoose";
import type { MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";
import { readBackgroundWorkerConfig } from "../config/background-worker.js";
import { Order } from "../models/order.model.js";
import {
  BackgroundJob,
  ensureBackgroundJobIndexes,
  type BackgroundJobDocument,
  type BackgroundJobPayload,
  type BackgroundJobType,
} from "../models/background-job.model.js";

export type BackgroundJobClaim = Readonly<{
  id: string;
  jobType: BackgroundJobType;
  payload: BackgroundJobPayload;
  relatedOrderId?: string;
  sourceEventId?: string;
  orderFanoutCursor?: string;
  alertFanoutCursor?: string;
  orderFanoutComplete: boolean;
  alertFanoutComplete: boolean;
  attemptCount: number;
  maxAttempts: number;
  workerId: string;
  claimToken: string;
  leaseExpiresAt: Date;
  processingStartedAt: Date;
  terminalizationOnly: boolean;
}>;

export type BackgroundJobErrorClass =
  | "worker_error"
  | "database_unavailable"
  | "processing_contention"
  | "transaction_unavailable"
  | "transactions_unsupported"
  | "financial_outcome_unknown"
  | "invalid_job_payload"
  | "invalid_order_state"
  | "business_rule_failure"
  | "retry_exhausted";

export type MarketDataFanoutProgress = Readonly<{
  orderCursor: string | null;
  alertCursor: string | null;
  ordersComplete: boolean;
  alertsComplete: boolean;
}>;

export type BackgroundJobPersistence = Readonly<{
  prepare: () => Promise<void>;
  cleanupCompletedJobs: (now: Date) => Promise<number>;
  enqueueOrderExpiry: (orderId: string, scheduledAt: Date) => Promise<void>;
  enqueueOrderExpiryInTransaction: (orderId: string, scheduledAt: Date, session: ClientSession) => Promise<void>;
  enqueueMarketDataEvent: (event: MarketDataPriceEvent, scheduledAt: Date) => Promise<void>;
  enqueueOrderEvaluationInTransaction: (orderId: string, event: MarketDataPriceEvent, session: ClientSession) => Promise<void>;
  enqueuePriceAlertEvaluationInTransaction: (alertId: string, event: MarketDataPriceEvent, session: ClientSession) => Promise<void>;
  claimNext: (workerId: string, now: Date, leaseMilliseconds: number) => Promise<BackgroundJobClaim | null>;
  renewClaim: (claim: BackgroundJobClaim, now: Date, leaseMilliseconds: number) => Promise<boolean>;
  renewClaimInTransaction: (claim: BackgroundJobClaim, now: Date, leaseMilliseconds: number, session: ClientSession) => Promise<boolean>;
  getMarketDataFanoutProgressInTransaction: (claim: BackgroundJobClaim, now: Date, session: ClientSession) => Promise<MarketDataFanoutProgress | null>;
  advanceMarketDataFanoutInTransaction: (
    claim: BackgroundJobClaim,
    progress: MarketDataFanoutProgress,
    now: Date,
    leaseMilliseconds: number,
    session: ClientSession,
  ) => Promise<"continued" | "completed" | "lease_lost">;
  completeClaim: (claim: BackgroundJobClaim, now: Date) => Promise<boolean>;
  completeClaimInTransaction: (claim: BackgroundJobClaim, now: Date, session: ClientSession) => Promise<boolean>;
  deadLetterClaimInTransaction: (
    claim: BackgroundJobClaim,
    now: Date,
    errorClass: BackgroundJobErrorClass,
    summary: string,
    durationMs: number,
    session: ClientSession,
  ) => Promise<boolean>;
  retryClaim: (claim: BackgroundJobClaim, now: Date, retryAt: Date, errorClass: BackgroundJobErrorClass, summary: string, durationMs: number) => Promise<boolean>;
  deadLetterClaim: (claim: BackgroundJobClaim, now: Date, errorClass: BackgroundJobErrorClass, summary: string, durationMs: number) => Promise<boolean>;
}>;

type NewJob = Readonly<{
  jobType: BackgroundJobType;
  payload: BackgroundJobPayload;
  relatedOrderId?: string;
  sourceEventId?: string;
  deduplicationKey: string;
  scheduledAt: Date;
  maxAttempts: number;
}>;

type BackgroundJobPersistenceOptions = Readonly<{
  maxAttempts: number;
  maxUnresolvedJobs?: number;
  completedJobRetentionMs?: number;
  findTerminalOrderIds?: (orderIds: readonly string[]) => Promise<readonly string[]>;
  model?: Model<BackgroundJobDocument>;
  createIndexes?: () => Promise<unknown>;
}>;

export class BackgroundJobCapacityError extends Error {
  constructor() {
    super("The unresolved background-job capacity has been reached.");
    this.name = "BackgroundJobCapacityError";
  }
}

const UNRESOLVED_JOB_STATUSES = ["PENDING", "PROCESSING", "RETRY_SCHEDULED", "DEAD_LETTERED"] as const;
const DEFAULT_MAX_UNRESOLVED_JOBS = 10_000;
const DEFAULT_COMPLETED_JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const CLEANUP_WARNING_INTERVAL_MS = 60 * 60 * 1_000;
const TERMINAL_ORDER_STATUSES = ["FILLED", "CANCELLED", "REJECTED", "EXPIRED"] as const;

function makeDeduplicationKey(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function copyEvent(event: MarketDataPriceEvent): MarketDataPriceEvent {
  return {
    ...event,
    instrument: { ...event.instrument },
    providerAt: new Date(event.providerAt.getTime()),
    receivedAt: new Date(event.receivedAt.getTime()),
  };
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function requireTransaction(session: ClientSession): void {
  if (!session.inTransaction()) throw new Error("Background job lifecycle writes require an active transaction.");
}

function toClaim(document: BackgroundJobDocument, terminalizationOnly = false): BackgroundJobClaim {
  if (!document.workerId || !document.claimToken || !document.leaseExpiresAt || !document.processingStartedAt) {
    throw new Error("Claimed background job is missing ownership metadata.");
  }
  return {
    id: document._id.toString(),
    jobType: document.jobType,
    payload: document.payload,
    ...(document.relatedOrderId === undefined ? {} : { relatedOrderId: document.relatedOrderId }),
    ...(document.sourceEventId === undefined ? {} : { sourceEventId: document.sourceEventId }),
    ...(document.orderFanoutCursor === undefined ? {} : { orderFanoutCursor: document.orderFanoutCursor }),
    ...(document.alertFanoutCursor === undefined ? {} : { alertFanoutCursor: document.alertFanoutCursor }),
    orderFanoutComplete: document.orderFanoutComplete,
    alertFanoutComplete: document.alertFanoutComplete,
    attemptCount: document.attemptCount,
    maxAttempts: document.maxAttempts,
    workerId: document.workerId,
    claimToken: document.claimToken,
    leaseExpiresAt: new Date(document.leaseExpiresAt.getTime()),
    processingStartedAt: new Date(document.processingStartedAt.getTime()),
    terminalizationOnly,
  };
}

export function createBackgroundJobPersistence(
  options: BackgroundJobPersistenceOptions,
): BackgroundJobPersistence {
  const model = options.model ?? BackgroundJob;
  const createIndexes = options.createIndexes ?? ensureBackgroundJobIndexes;
  const maxUnresolvedJobs = options.maxUnresolvedJobs ?? DEFAULT_MAX_UNRESOLVED_JOBS;
  const completedJobRetentionMs = options.completedJobRetentionMs ?? DEFAULT_COMPLETED_JOB_RETENTION_MS;
  const findTerminalOrderIds = options.findTerminalOrderIds ?? (async (orderIds: readonly string[]) => {
    const orders = await Order.find({
      _id: { $in: [...orderIds] },
      status: { $in: [...TERMINAL_ORDER_STATUSES] },
    }).select({ _id: 1 }).lean().exec();
    return orders.map((order) => order._id.toString());
  });
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1 || options.maxAttempts > 100) {
    throw new TypeError("Background job retry configuration is invalid.");
  }
  if (!Number.isSafeInteger(maxUnresolvedJobs) || maxUnresolvedJobs < 1 ||
    !Number.isSafeInteger(completedJobRetentionMs) || completedJobRetentionMs < 86_400_000) {
    throw new TypeError("Background job capacity or retention configuration is invalid.");
  }
  let indexInitialization: Promise<void> | null = null;
  let lastCompletedCleanupAt = 0;
  let lastCapacityWarningAt = 0;
  let lastCleanupWarningAt = 0;

  async function prepare(): Promise<void> {
    indexInitialization ??= createIndexes().then(() => undefined).catch((error: unknown) => {
      indexInitialization = null;
      throw error;
    });
    await indexInitialization;
  }

  async function cleanupCompletedJobs(now: Date): Promise<number> {
    if (!isValidDate(now)) throw new TypeError("A valid cleanup time is required.");
    if (now.getTime() - lastCompletedCleanupAt < CLEANUP_INTERVAL_MS) return 0;
    const cutoff = new Date(now.getTime() - completedJobRetentionMs);
    const candidates = await model.find({
      jobType: "ORDER_EXPIRY",
      status: "COMPLETED",
      completedAt: { $lt: cutoff },
      relatedOrderId: { $exists: true },
    }).select({ _id: 1, relatedOrderId: 1 }).lean().exec();
    const orderIds = [...new Set(candidates.flatMap((job) =>
      typeof job.relatedOrderId === "string" ? [job.relatedOrderId] : []))];
    const terminalOrderIds = new Set(
      orderIds.length > 0 ? await findTerminalOrderIds(orderIds) : [],
    );
    const jobIds = candidates
      .filter((job) => typeof job.relatedOrderId === "string" && terminalOrderIds.has(job.relatedOrderId))
      .map((job) => job._id);
    if (jobIds.length === 0) {
      lastCompletedCleanupAt = now.getTime();
      return 0;
    }
    const result = await model.deleteMany({
      _id: { $in: jobIds },
      jobType: "ORDER_EXPIRY",
      status: "COMPLETED",
      completedAt: { $lt: cutoff },
    }).exec();
    lastCompletedCleanupAt = now.getTime();
    return result.deletedCount;
  }

  async function enqueue(input: NewJob, session?: ClientSession): Promise<void> {
    if (session) requireTransaction(session);
    if (!isValidDate(input.scheduledAt)) throw new TypeError("A valid background-job schedule is required.");
    const filter = { deduplicationKey: input.deduplicationKey };
    const existing = model.findOne(filter).select({ _id: 1 });
    if (session) existing.session(session);
    if (await existing.lean().exec()) return;

    if (!session) {
      try {
        await cleanupCompletedJobs(new Date());
      } catch {
        const now = Date.now();
        if (now - lastCleanupWarningAt >= CLEANUP_WARNING_INTERVAL_MS) {
          console.warn(JSON.stringify({
            component: "persistent_order_queue",
            outcome: "completed_job_cleanup_failed",
          }));
          lastCleanupWarningAt = now;
        }
      }
    }
    const unresolvedCount = model.countDocuments({ status: { $in: UNRESOLVED_JOB_STATUSES } });
    if (session) unresolvedCount.session(session);
    const unresolvedJobs = await unresolvedCount.exec();
    if (unresolvedJobs >= maxUnresolvedJobs) {
      const now = Date.now();
      if (now - lastCapacityWarningAt >= 60_000) {
        console.warn(JSON.stringify({
          component: "persistent_order_queue",
          outcome: "capacity_reached",
          unresolvedJobs,
          maxUnresolvedJobs,
        }));
        lastCapacityWarningAt = now;
      }
      throw new BackgroundJobCapacityError();
    }

    const update = {
      $setOnInsert: {
        jobType: input.jobType,
        payload: input.payload,
        ...(input.relatedOrderId === undefined ? {} : { relatedOrderId: input.relatedOrderId }),
        ...(input.sourceEventId === undefined ? {} : { sourceEventId: input.sourceEventId }),
        deduplicationKey: input.deduplicationKey,
        status: "PENDING",
        scheduledAt: input.scheduledAt,
        attemptCount: 0,
        maxAttempts: input.maxAttempts,
      },
    };
    await model.updateOne(filter, update, {
      upsert: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    }).exec();
  }

  function eventJobKey(kind: string, event: MarketDataPriceEvent, relatedId = ""): string {
    return makeDeduplicationKey(
      `${kind}\u0000${relatedId}\u0000${event.providerId}\u0000${event.instrument.exchange}\u0000${event.instrument.symbol}\u0000${event.eventId}`,
    );
  }

  async function claimNext(workerId: string, now: Date, leaseMilliseconds: number): Promise<BackgroundJobClaim | null> {
    await prepare();
    if (!workerId || workerId.length > 128 || !isValidDate(now) ||
      !Number.isSafeInteger(leaseMilliseconds) || leaseMilliseconds < 1) return null;

    const dueOrExpiredLease = {
      $or: [
        { status: { $in: ["PENDING", "RETRY_SCHEDULED"] }, scheduledAt: { $lte: now } },
        { status: "PROCESSING", leaseExpiresAt: { $lte: now } },
      ],
    };
    await model.updateMany(
      {
        $and: [
          dueOrExpiredLease,
          { jobType: { $nin: ["ORDER_EVALUATION", "ORDER_EXPIRY"] } },
          { $expr: { $gte: ["$attemptCount", "$maxAttempts"] } },
        ],
      },
      {
        $set: {
          status: "DEAD_LETTERED",
          deadLetteredAt: now,
          lastErrorClass: "retry_exhausted",
          lastErrorSummary: "The bounded retry limit was reached.",
          lastErrorAt: now,
        },
        $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 },
      },
    ).exec();

    const claimToken = randomUUID();
    const terminalizationJob = await model.findOneAndUpdate(
      {
        $and: [
          dueOrExpiredLease,
          { jobType: { $in: ["ORDER_EVALUATION", "ORDER_EXPIRY"] } },
          { $expr: { $gte: ["$attemptCount", "$maxAttempts"] } },
        ],
      },
      {
        $set: {
          status: "PROCESSING",
          workerId,
          claimToken,
          leaseExpiresAt: new Date(now.getTime() + leaseMilliseconds),
          processingStartedAt: now,
          completedAt: null,
          deadLetteredAt: null,
        },
      },
      { new: true, sort: { scheduledAt: 1, createdAt: 1, _id: 1 } },
    ).exec();
    if (terminalizationJob) return toClaim(terminalizationJob, true);

    const document = await model.findOneAndUpdate(
      {
        $and: [dueOrExpiredLease, { $expr: { $lt: ["$attemptCount", "$maxAttempts"] } }],
      },
      {
        $set: {
          status: "PROCESSING",
          workerId,
          claimToken,
          leaseExpiresAt: new Date(now.getTime() + leaseMilliseconds),
          processingStartedAt: now,
          completedAt: null,
          deadLetteredAt: null,
        },
        $inc: { attemptCount: 1 },
      },
      { new: true, sort: { scheduledAt: 1, createdAt: 1, _id: 1 } },
    ).exec();
    return document ? toClaim(document) : null;
  }

  function ownershipFilter(claim: BackgroundJobClaim, now: Date) {
    return {
      _id: claim.id,
      status: "PROCESSING",
      workerId: claim.workerId,
      claimToken: claim.claimToken,
      leaseExpiresAt: { $gt: now },
    };
  }

  async function renewClaim(claim: BackgroundJobClaim, now: Date, leaseMilliseconds: number): Promise<boolean> {
    if (!isValidDate(now) || !Number.isSafeInteger(leaseMilliseconds) || leaseMilliseconds < 1) return false;
    const result = await model.updateOne(
      ownershipFilter(claim, now),
      { $set: { leaseExpiresAt: new Date(now.getTime() + leaseMilliseconds) } },
    ).exec();
    return result.modifiedCount === 1;
  }

  async function renewClaimInTransaction(
    claim: BackgroundJobClaim,
    now: Date,
    leaseMilliseconds: number,
    session: ClientSession,
  ): Promise<boolean> {
    requireTransaction(session);
    if (!isValidDate(now) || !Number.isSafeInteger(leaseMilliseconds) || leaseMilliseconds < 1) return false;
    const result = await model.updateOne(
      ownershipFilter(claim, now),
      { $set: { leaseExpiresAt: new Date(now.getTime() + leaseMilliseconds) } },
      { session },
    ).exec();
    return result.modifiedCount === 1;
  }

  async function getMarketDataFanoutProgressInTransaction(
    claim: BackgroundJobClaim,
    now: Date,
    session: ClientSession,
  ): Promise<MarketDataFanoutProgress | null> {
    requireTransaction(session);
    const document = await model.findOne({
      ...ownershipFilter(claim, now),
      jobType: "MARKET_DATA_EVENT",
    }).session(session).lean().exec();
    if (!document) return null;
    return {
      orderCursor: document.orderFanoutCursor ?? null,
      alertCursor: document.alertFanoutCursor ?? null,
      ordersComplete: document.orderFanoutComplete,
      alertsComplete: document.alertFanoutComplete,
    };
  }

  async function advanceMarketDataFanoutInTransaction(
    claim: BackgroundJobClaim,
    progress: MarketDataFanoutProgress,
    now: Date,
    leaseMilliseconds: number,
    session: ClientSession,
  ): Promise<"continued" | "completed" | "lease_lost"> {
    requireTransaction(session);
    const completed = progress.ordersComplete && progress.alertsComplete;
    const result = await model.updateOne(
      ownershipFilter(claim, now),
      {
        $set: {
          ...(progress.orderCursor === null ? {} : { orderFanoutCursor: progress.orderCursor }),
          ...(progress.alertCursor === null ? {} : { alertFanoutCursor: progress.alertCursor }),
          orderFanoutComplete: progress.ordersComplete,
          alertFanoutComplete: progress.alertsComplete,
          ...(completed ? { status: "COMPLETED", completedAt: now } : { leaseExpiresAt: new Date(now.getTime() + leaseMilliseconds) }),
          ...(completed ? { lastDurationMs: Math.max(0, now.getTime() - claim.processingStartedAt.getTime()) } : {}),
        },
        ...(completed ? { $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 } } : {}),
      },
      { session },
    ).exec();
    if (result.modifiedCount !== 1) return "lease_lost";
    return completed ? "completed" : "continued";
  }

  async function completeClaimInTransaction(
    claim: BackgroundJobClaim,
    now: Date,
    session: ClientSession,
  ): Promise<boolean> {
    requireTransaction(session);
    const result = await model.updateOne(
      ownershipFilter(claim, now),
      {
        $set: { status: "COMPLETED", completedAt: now, lastDurationMs: Math.max(0, now.getTime() - claim.processingStartedAt.getTime()) },
        $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 },
      },
      { session },
    ).exec();
    return result.modifiedCount === 1;
  }

  async function deadLetterClaimInTransaction(
    claim: BackgroundJobClaim,
    now: Date,
    errorClass: BackgroundJobErrorClass,
    summary: string,
    durationMs: number,
    session: ClientSession,
  ): Promise<boolean> {
    requireTransaction(session);
    if (!isValidDate(now)) return false;
    const result = await model.updateOne(
      ownershipFilter(claim, now),
      {
        $set: {
          status: "DEAD_LETTERED",
          deadLetteredAt: now,
          lastErrorClass: errorClass,
          lastErrorSummary: summary,
          lastErrorAt: now,
          lastDurationMs: Math.max(0, durationMs),
        },
        $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 },
      },
      { session },
    ).exec();
    return result.modifiedCount === 1;
  }

  return Object.freeze({
    prepare,
    cleanupCompletedJobs,
    async enqueueOrderExpiry(orderId, scheduledAt) {
      await prepare();
      const deduplicationKey = makeDeduplicationKey(`order-expiry\u0000${orderId}`);
      await enqueue({
        jobType: "ORDER_EXPIRY",
        payload: { orderId },
        relatedOrderId: orderId,
        deduplicationKey,
        scheduledAt,
        maxAttempts: options.maxAttempts,
      });
    },
    async enqueueOrderExpiryInTransaction(orderId, scheduledAt, session) {
      await prepare();
      requireTransaction(session);
      const deduplicationKey = makeDeduplicationKey(`order-expiry\u0000${orderId}`);
      await enqueue({
        jobType: "ORDER_EXPIRY",
        payload: { orderId },
        relatedOrderId: orderId,
        deduplicationKey,
        scheduledAt,
        maxAttempts: options.maxAttempts,
      }, session);
    },
    async enqueueMarketDataEvent(event, scheduledAt) {
      await prepare();
      await enqueue({
        jobType: "MARKET_DATA_EVENT",
        payload: { event: copyEvent(event) },
        sourceEventId: event.eventId,
        deduplicationKey: eventJobKey("market-data", event),
        scheduledAt,
        maxAttempts: options.maxAttempts,
      });
    },
    async enqueueOrderEvaluationInTransaction(orderId, event, session) {
      await prepare();
      requireTransaction(session);
      await enqueue({
        jobType: "ORDER_EVALUATION",
        payload: { orderId, event: copyEvent(event) },
        relatedOrderId: orderId,
        sourceEventId: event.eventId,
        deduplicationKey: eventJobKey("order-evaluation", event, orderId),
        scheduledAt: event.receivedAt,
        maxAttempts: options.maxAttempts,
      }, session);
    },
    async enqueuePriceAlertEvaluationInTransaction(alertId, event, session) {
      await prepare();
      requireTransaction(session);
      await enqueue({
        jobType: "PRICE_ALERT_EVALUATION",
        payload: { alertId, event: copyEvent(event) },
        sourceEventId: event.eventId,
        deduplicationKey: eventJobKey("price-alert-evaluation", event, alertId),
        scheduledAt: event.receivedAt,
        maxAttempts: options.maxAttempts,
      }, session);
    },
    claimNext,
    renewClaim,
    renewClaimInTransaction,
    getMarketDataFanoutProgressInTransaction,
    advanceMarketDataFanoutInTransaction,
    async completeClaim(claim, now) {
      const result = await model.updateOne(
        ownershipFilter(claim, now),
        {
          $set: { status: "COMPLETED", completedAt: now, lastDurationMs: Math.max(0, now.getTime() - claim.processingStartedAt.getTime()) },
          $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 },
        },
      ).exec();
      return result.modifiedCount === 1;
    },
    completeClaimInTransaction,
    deadLetterClaimInTransaction,
    async retryClaim(claim, now, retryAt, errorClass, summary, durationMs) {
      const result = await model.updateOne(
        ownershipFilter(claim, now),
        {
          $set: {
            status: "RETRY_SCHEDULED",
            scheduledAt: retryAt,
            lastErrorClass: errorClass,
            lastErrorSummary: summary,
            lastErrorAt: now,
            lastDurationMs: Math.max(0, durationMs),
          },
          $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 },
        },
      ).exec();
      return result.modifiedCount === 1;
    },
    async deadLetterClaim(claim, now, errorClass, summary, durationMs) {
      const result = await model.updateOne(
        ownershipFilter(claim, now),
        {
          $set: {
            status: "DEAD_LETTERED",
            deadLetteredAt: now,
            lastErrorClass: errorClass,
            lastErrorSummary: summary,
            lastErrorAt: now,
            lastDurationMs: Math.max(0, durationMs),
          },
          $unset: { workerId: 1, claimToken: 1, leaseExpiresAt: 1 },
        },
      ).exec();
      return result.modifiedCount === 1;
    },
  });
}

export const backgroundWorkerConfig = readBackgroundWorkerConfig();
export const backgroundJobPersistence = createBackgroundJobPersistence({
  maxAttempts: backgroundWorkerConfig.maxAttempts,
  maxUnresolvedJobs: backgroundWorkerConfig.maxUnresolvedJobs,
  completedJobRetentionMs: backgroundWorkerConfig.completedJobRetentionMs,
});
import type { ClientSession } from "mongoose";
import { DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS, validateMarketDataPriceEvent } from "../domain/market-data/market-data.validation.js";
import type { MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";
import { Order } from "../models/order.model.js";
import { isValidBackgroundJobPayload } from "../models/background-job.model.js";
import { DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS } from "./market-order-eligibility.service.js";
import type { PriceAlertService } from "./price-alert.service.js";
import type { PriceAlertPersistence } from "./price-alert-persistence.service.js";
import type { LimitOrderService } from "./limit-order.service.js";
import type { createOrderLifecycleService } from "./order-lifecycle.service.js";
import type {
  BackgroundJobClaim,
  BackgroundJobErrorClass,
  BackgroundJobPersistence,
} from "./background-job-persistence.service.js";
import { ConditionalOrderProcessingError, type ConditionalOrderExecutionResult } from "./conditional-order-execution.service.js";
import { MongoTransactionError } from "./mongo-transaction.service.js";

export class BackgroundJobProcessingError extends Error {
  constructor(
    readonly classification: BackgroundJobErrorClass,
    readonly retryable: boolean,
    readonly safeSummary: string,
  ) {
    super(safeSummary);
    this.name = "BackgroundJobProcessingError";
  }
}

export type BackgroundJobProcessor = Readonly<{
  process: (claim: BackgroundJobClaim) => Promise<"completed" | "completed_atomically" | "lease_lost">;
  terminalizeAndDeadLetter: (
    claim: BackgroundJobClaim,
    now: Date,
    errorClass: BackgroundJobErrorClass,
    summary: string,
    durationMs: number,
  ) => Promise<boolean>;
}>;

type BackgroundJobProcessorOptions = Readonly<{
  queue: BackgroundJobPersistence;
  limitOrderService: Pick<LimitOrderService, "processExpiryJob">;
  priceAlertService: Pick<PriceAlertService, "evaluateEvent">;
  priceAlertPersistence: Pick<PriceAlertPersistence, "findActiveForInstrument">;
  processConditionalOrder: (
    claim: BackgroundJobClaim,
    orderId: string,
    event: MarketDataPriceEvent,
  ) => Promise<ConditionalOrderExecutionResult>;
  orderLifecycle: Pick<
    ReturnType<typeof createOrderLifecycleService>,
    "prepare" | "markConditionalOrderForReconciliationInTransaction"
  >;
  withTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
  maxEventFanout: number;
  leaseMilliseconds: number;
  clock?: () => Date;
}>;

function transactionFailure(error: unknown): BackgroundJobProcessingError {
  if (error instanceof MongoTransactionError) {
    const classification = error.code === "transaction_unsupported"
      ? "transactions_unsupported"
      : "transaction_unavailable";
    return new BackgroundJobProcessingError(classification, true, "MongoDB transaction processing is temporarily unavailable.");
  }
  return new BackgroundJobProcessingError("database_unavailable", true, "Background job persistence is temporarily unavailable.");
}

function requireEvent(value: unknown): MarketDataPriceEvent {
  const validated = validateMarketDataPriceEvent(value);
  if (!validated.success) {
    throw new BackgroundJobProcessingError("invalid_job_payload", false, "The persisted market event is invalid.");
  }
  return validated.event;
}

function orderJobOrderIds(claim: BackgroundJobClaim): readonly string[] {
  if (claim.jobType !== "ORDER_EXPIRY" && claim.jobType !== "ORDER_EVALUATION") return [];
  const orderIds = new Set<string>();
  const relatedOrderId = claim.relatedOrderId;
  if (
    typeof relatedOrderId === "string" &&
    isValidBackgroundJobPayload("ORDER_EXPIRY", { orderId: relatedOrderId })
  ) {
    orderIds.add(relatedOrderId);
  }
  if (
    typeof claim.payload === "object" &&
    claim.payload !== null &&
    "orderId" in claim.payload &&
    isValidBackgroundJobPayload("ORDER_EXPIRY", { orderId: claim.payload.orderId })
  ) orderIds.add(claim.payload.orderId);
  return [...orderIds];
}

function hasConsistentJobReferences(claim: BackgroundJobClaim): boolean {
  if (!isValidBackgroundJobPayload(claim.jobType, claim.payload)) return false;
  switch (claim.jobType) {
    case "ORDER_EXPIRY":
      return "orderId" in claim.payload &&
        claim.relatedOrderId === claim.payload.orderId &&
        claim.sourceEventId === undefined;
    case "MARKET_DATA_EVENT":
      return "event" in claim.payload &&
        !("orderId" in claim.payload) &&
        !("alertId" in claim.payload) &&
        claim.relatedOrderId === undefined &&
        claim.sourceEventId === claim.payload.event.eventId;
    case "ORDER_EVALUATION":
      return "orderId" in claim.payload &&
        "event" in claim.payload &&
        claim.relatedOrderId === claim.payload.orderId &&
        claim.sourceEventId === claim.payload.event.eventId;
    case "PRICE_ALERT_EVALUATION":
      return "alertId" in claim.payload &&
        "event" in claim.payload &&
        claim.relatedOrderId === undefined &&
        claim.sourceEventId === claim.payload.event.eventId;
  }
}

function isSafeEventForEvaluation(event: MarketDataPriceEvent, now: Date): boolean {
  return event.dataMode === "realtime" &&
    event.providerAt.getTime() <= now.getTime() &&
    event.receivedAt.getTime() <= now.getTime() &&
    now.getTime() - event.providerAt.getTime() <= DEFAULT_MARKET_DATA_FRESHNESS_WINDOW_MS;
}

function mapConditionalError(error: ConditionalOrderProcessingError): BackgroundJobProcessingError {
  if (error.classification === "processing_contention") {
    return new BackgroundJobProcessingError("processing_contention", true, "The order changed concurrently and will be re-evaluated.");
  }
  if (error.classification === "invalid_event") {
    return new BackgroundJobProcessingError("invalid_job_payload", false, "The persisted market event is invalid for order evaluation.");
  }
  if (error.classification === "business_rule_failure") {
    return new BackgroundJobProcessingError("business_rule_failure", false, "The persisted order state failed a financial safety check.");
  }
  return new BackgroundJobProcessingError("database_unavailable", true, "Conditional order persistence is temporarily unavailable.");
}

export function createBackgroundJobProcessor(options: BackgroundJobProcessorOptions): BackgroundJobProcessor {
  if (!Number.isSafeInteger(options.maxEventFanout) || options.maxEventFanout < 1 ||
    !Number.isSafeInteger(options.leaseMilliseconds) || options.leaseMilliseconds < 1_000) {
    throw new TypeError("Background job processor limits are invalid.");
  }
  const clock = options.clock ?? (() => new Date());

  async function terminalizeAndDeadLetter(
    claim: BackgroundJobClaim,
    now: Date,
    errorClass: BackgroundJobErrorClass,
    summary: string,
    durationMs: number,
  ): Promise<boolean> {
    const orderIds = orderJobOrderIds(claim);
    const shouldMarkOrders = orderIds.length > 0;
    if (shouldMarkOrders) {
      await options.orderLifecycle.prepare();
    }

    return options.withTransaction(async (session) => {
      for (const orderId of orderIds) {
        const result = await options.orderLifecycle.markConditionalOrderForReconciliationInTransaction(
          orderId,
          session,
        );
        if (
          result.kind !== "reconciliation_required" &&
          result.kind !== "already_reconciliation_required" &&
          result.kind !== "order_not_pending" &&
          result.kind !== "order_not_found"
        ) throw new Error("Conditional order could not be held for reconciliation.");
      }
      const deadLettered = await options.queue.deadLetterClaimInTransaction(
        claim,
        now,
        errorClass,
        summary,
        durationMs,
        session,
      );
      if (!deadLettered) throw new Error("Background job claim was lost before terminalization.");
      return true;
    });
  }

  async function completeMarketEventFanout(
    claim: BackgroundJobClaim,
    event: MarketDataPriceEvent,
  ): Promise<"completed_atomically" | "completed" | "lease_lost"> {
    for (;;) {
      const now = clock();
      if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime())) {
        throw new BackgroundJobProcessingError("worker_error", true, "The worker clock is unavailable.");
      }
      if (!isSafeEventForEvaluation(event, now)) return "completed";

      try {
        const pageResult = await options.withTransaction(async (session) => {
          const renewed = await options.queue.renewClaimInTransaction(claim, now, options.leaseMilliseconds, session);
          if (!renewed) return "lease_lost" as const;
          const progress = await options.queue.getMarketDataFanoutProgressInTransaction(claim, now, session);
          if (!progress) return "lease_lost" as const;

          let orderCursor = progress.orderCursor;
          let ordersComplete = progress.ordersComplete;
          if (!ordersComplete && now.getTime() - event.providerAt.getTime() > DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS) {
            ordersComplete = true;
          } else if (!ordersComplete) {
            const eligibleOrders = await Order.find({
              exchange: event.instrument.exchange,
              symbol: event.instrument.symbol,
              status: "PENDING",
              filledQuantity: 0,
              bracketRole: { $exists: false },
              bracketId: { $exists: false },
              bracketTakeProfitOrderId: { $exists: false },
              bracketStopLossOrderId: { $exists: false },
              bracketParentOrderId: { $exists: false },
              bracketOcoPeerOrderId: { $exists: false },
              bracketActive: { $exists: false },
              ...(orderCursor ? { _id: { $gt: orderCursor } } : {}),
              $or: [
                { orderType: "LIMIT", side: "BUY", limitPricePaise: { $gte: event.pricePaise } },
                { orderType: "LIMIT", side: "SELL", limitPricePaise: { $lte: event.pricePaise } },
                { orderType: "STOP_LOSS", side: "SELL", stopPricePaise: { $gte: event.pricePaise } },
              ],
              $and: [{
                $or: [
                  { expiresAt: { $exists: false } },
                  { expiresAt: { $gt: now } },
                ],
              }],
            })
              .select({ _id: 1 })
              .sort({ _id: 1 })
              .limit(options.maxEventFanout + 1)
              .session(session)
              .lean()
              .exec();
            const hasMoreOrders = eligibleOrders.length > options.maxEventFanout;
            const orderPage = eligibleOrders.slice(0, options.maxEventFanout);
            for (const order of orderPage) {
              await options.queue.enqueueOrderEvaluationInTransaction(order._id.toString(), event, session);
            }
            if (orderPage.length > 0) orderCursor = orderPage[orderPage.length - 1]!._id.toString();
            ordersComplete = !hasMoreOrders;
          }

          let alertCursor = progress.alertCursor;
          let alertsComplete = progress.alertsComplete;
          if (!alertsComplete) {
            const activeAlerts = await options.priceAlertPersistence.findActiveForInstrument(
              event.instrument.exchange,
              event.instrument.symbol,
              options.maxEventFanout + 1,
              session,
              alertCursor,
            );
            const hasMoreAlerts = activeAlerts.length > options.maxEventFanout;
            const alertPage = activeAlerts.slice(0, options.maxEventFanout);
            for (const alert of alertPage) {
              await options.queue.enqueuePriceAlertEvaluationInTransaction(alert.id, event, session);
            }
            if (alertPage.length > 0) alertCursor = alertPage[alertPage.length - 1]!.id;
            alertsComplete = !hasMoreAlerts;
          }

          const advanced = await options.queue.advanceMarketDataFanoutInTransaction(
            claim,
            { orderCursor, alertCursor, ordersComplete, alertsComplete },
            now,
            options.leaseMilliseconds,
            session,
          );
          if (advanced === "lease_lost") {
            throw new BackgroundJobProcessingError("processing_contention", true, "The market event claim expired before checkpointing.");
          }
          return advanced;
        });
        if (pageResult === "lease_lost") return "lease_lost";
        if (pageResult === "completed") return "completed_atomically";
      } catch (error) {
        if (error instanceof BackgroundJobProcessingError) throw error;
        throw transactionFailure(error);
      }
    }
  }

  async function process(claim: BackgroundJobClaim): Promise<"completed" | "completed_atomically" | "lease_lost"> {
    if (!hasConsistentJobReferences(claim)) {
      throw new BackgroundJobProcessingError("invalid_job_payload", false, "The persisted job payload is invalid.");
    }
    if (claim.jobType === "ORDER_EXPIRY") {
      const payload = claim.payload as Readonly<{ orderId: string }>;
      const result = await options.limitOrderService.processExpiryJob(payload.orderId);
      if (result.kind === "processed") return "completed";
      if (result.kind === "transaction_commit_unknown" || result.kind === "transaction_commit_failed") {
        throw new BackgroundJobProcessingError("financial_outcome_unknown", false, "Order expiry outcome requires reconciliation.");
      }
      if (result.kind === "transaction_unsupported" || result.kind === "transaction_unavailable") {
        throw new BackgroundJobProcessingError(result.kind === "transaction_unsupported" ? "transactions_unsupported" : "transaction_unavailable", true, "Order expiry transaction is temporarily unavailable.");
      }
      throw new BackgroundJobProcessingError("database_unavailable", true, "Order expiry processing is temporarily unavailable.");
    }
    if (claim.jobType === "MARKET_DATA_EVENT") {
      const payload = claim.payload as Readonly<{ event: MarketDataPriceEvent }>;
      const event = requireEvent(payload.event);
      const result = await completeMarketEventFanout(claim, event);
      return result;
    }
    if (claim.jobType === "ORDER_EVALUATION") {
      const payload = claim.payload as Readonly<{ orderId: string; event: MarketDataPriceEvent }>;
      try {
        const result = await options.processConditionalOrder(claim, payload.orderId, payload.event);
        return result.kind;
      } catch (error) {
        if (error instanceof ConditionalOrderProcessingError) throw mapConditionalError(error);
        if (
          error instanceof MongoTransactionError &&
          (error.code === "transaction_commit_unknown" || error.code === "transaction_commit_failed")
        ) {
          throw new BackgroundJobProcessingError("financial_outcome_unknown", false, "Conditional execution outcome requires reconciliation.");
        }
        if (error instanceof MongoTransactionError) throw transactionFailure(error);
        throw new BackgroundJobProcessingError("database_unavailable", true, "Conditional order processing is temporarily unavailable.");
      }
    }
    const payload = claim.payload as Readonly<{ alertId: string; event: MarketDataPriceEvent }>;
    const event = requireEvent(payload.event);
    const result = await options.priceAlertService.evaluateEvent(payload.alertId, event);
    if (result.kind === "unavailable") {
      throw new BackgroundJobProcessingError("database_unavailable", true, "Price-alert evaluation is temporarily unavailable.");
    }
    if (result.kind === "invalid_id") {
      throw new BackgroundJobProcessingError("invalid_job_payload", false, "The persisted alert reference is invalid.");
    }
    return "completed";
  }

  return Object.freeze({ process, terminalizeAndDeadLetter });
}
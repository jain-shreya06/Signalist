import type { ClientSession } from "mongoose";
import { calculateGrossExecutionValuePaise } from "../domain/trade-execution.js";
import { calculateLimitOrderReservation } from "../domain/limit-order-rules.js";
import { validateMarketDataPriceEvent } from "../domain/market-data/market-data.validation.js";
import type { MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";
import type { OrderDocument } from "../models/order.model.js";
import type { BackgroundJobClaim, BackgroundJobPersistence } from "./background-job-persistence.service.js";
import { DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS, type MarketOrderEligibilityService } from "./market-order-eligibility.service.js";
import type { createOrderLifecycleService } from "./order-lifecycle.service.js";
import type { createPortfolioPersistenceService } from "./portfolio-persistence.service.js";
import type { createPositionPersistenceService } from "./position-persistence.service.js";
import { MongoTransactionError } from "./mongo-transaction.service.js";
import { fillPendingConditionalOrderForBackgroundProcessing } from "./order-lifecycle.internal.js";

export type ConditionalOrderExecutionResult = Readonly<{
  kind: "completed" | "completed_atomically" | "lease_lost";
}>;

export class ConditionalOrderProcessingError extends Error {
  constructor(
    readonly classification:
      | "processing_contention"
      | "database_unavailable"
      | "business_rule_failure"
      | "invalid_event",
  ) {
    super("Conditional order processing could not safely complete.");
    this.name = "ConditionalOrderProcessingError";
  }
}

type ConditionalOrderExecutionDependencies = Readonly<{
  findOrderById: (orderId: string, session?: ClientSession) => Promise<OrderDocument | null>;
  withTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
  orderLifecycle: Pick<ReturnType<typeof createOrderLifecycleService>, "prepare">;
  portfolio: Pick<ReturnType<typeof createPortfolioPersistenceService>, "prepare" | "releaseReservedCash" | "debitAvailableCash" | "creditAvailableCash">;
  positions: Pick<ReturnType<typeof createPositionPersistenceService>, "prepare" | "addPositionForPurchase" | "consumeReservedShares">;
  eligibility: Pick<MarketOrderEligibilityService, "evaluateExchangeSession">;
  queue: Pick<BackgroundJobPersistence, "renewClaimInTransaction" | "completeClaim" | "completeClaimInTransaction">;
  getCachedPriceSnapshot: (instrument: MarketDataPriceEvent["instrument"]) => Promise<Readonly<{
    event: MarketDataPriceEvent;
    freshness: "fresh" | "stale";
  }> | undefined>;
  leaseMilliseconds: number;
  clock?: () => Date;
}>;

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function isPendingConditionalOrder(order: OrderDocument, event: MarketDataPriceEvent, now: Date): boolean {
  if (
    order.status !== "PENDING" || order.filledQuantity !== 0 ||
    (order.orderType !== "LIMIT" && order.orderType !== "STOP_LOSS") ||
    order.bracketRole !== undefined || order.bracketId !== undefined || order.bracketActive !== undefined ||
    order.bracketTakeProfitOrderId !== undefined || order.bracketStopLossOrderId !== undefined ||
    order.bracketParentOrderId !== undefined || order.bracketOcoPeerOrderId !== undefined ||
    order.exchange !== event.instrument.exchange || order.symbol !== event.instrument.symbol ||
    order.createdAt.getTime() > event.providerAt.getTime() ||
    (order.expiresAt !== undefined && order.expiresAt.getTime() <= now.getTime())
  ) return false;
  if (order.orderType === "LIMIT") {
    if (order.limitPricePaise === undefined) return false;
    return order.side === "BUY"
      ? event.pricePaise <= order.limitPricePaise
      : order.side === "SELL" && event.pricePaise >= order.limitPricePaise;
  }
  return order.side === "SELL" && order.stopPricePaise !== undefined && event.pricePaise <= order.stopPricePaise;
}

function isFreshExecutionEvent(event: MarketDataPriceEvent, now: Date): boolean {
  return event.dataMode === "realtime" &&
    event.providerAt.getTime() <= now.getTime() &&
    event.receivedAt.getTime() <= now.getTime() &&
    now.getTime() - event.providerAt.getTime() <= DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS;
}

async function isCurrentCachedEvent(
  event: MarketDataPriceEvent,
  getCachedPriceSnapshot: ConditionalOrderExecutionDependencies["getCachedPriceSnapshot"],
): Promise<boolean> {
  const cached = await getCachedPriceSnapshot(event.instrument);
  return Boolean(
    cached && cached.freshness === "fresh" &&
    cached.event.providerId === event.providerId &&
    cached.event.eventId === event.eventId &&
    cached.event.currency === event.currency &&
    cached.event.instrument.exchange === event.instrument.exchange &&
    cached.event.instrument.symbol === event.instrument.symbol &&
    cached.event.pricePaise === event.pricePaise &&
    cached.event.providerAt.getTime() === event.providerAt.getTime() &&
    cached.event.receivedAt.getTime() === event.receivedAt.getTime() &&
    cached.event.providerInstrumentId === event.providerInstrumentId &&
    cached.event.dataMode === event.dataMode,
  );
}

function sessionContainsInstant(
  decision: Awaited<ReturnType<MarketOrderEligibilityService["evaluateExchangeSession"]>>,
  instant: Date,
): boolean {
  return decision.eligible &&
    instant.getTime() >= decision.session.opensAt.getTime() &&
    instant.getTime() < decision.session.closesAt.getTime();
}

function orderMutationSucceeded(result: { kind: string }, allowed: readonly string[]): boolean {
  return allowed.includes(result.kind);
}

export function createConditionalOrderExecutionService(
  dependencies: ConditionalOrderExecutionDependencies,
) {
  const clock = dependencies.clock ?? (() => new Date());
  if (!Number.isSafeInteger(dependencies.leaseMilliseconds) || dependencies.leaseMilliseconds < 1_000) {
    throw new TypeError("Conditional order lease configuration is invalid.");
  }

  async function completeWithoutExecution(claim: BackgroundJobClaim, now: Date): Promise<ConditionalOrderExecutionResult> {
    const completed = await dependencies.queue.completeClaim(claim, now);
    return { kind: completed ? "completed" : "lease_lost" };
  }

  async function processClaimedOrderEvaluation(
    claim: BackgroundJobClaim,
    orderId: string,
    value: MarketDataPriceEvent,
  ): Promise<ConditionalOrderExecutionResult> {
    const validated = validateMarketDataPriceEvent(value);
    if (!validated.success || claim.jobType !== "ORDER_EVALUATION") {
      throw new ConditionalOrderProcessingError("invalid_event");
    }
    const event = validated.event;
    let now = clock();
    if (!isValidDate(now)) throw new ConditionalOrderProcessingError("database_unavailable");
    if (!isFreshExecutionEvent(event, now) || !await isCurrentCachedEvent(event, dependencies.getCachedPriceSnapshot)) {
      return completeWithoutExecution(claim, now);
    }

    const sessionDecision = await dependencies.eligibility.evaluateExchangeSession(event.instrument.exchange, now);
    if (!sessionDecision.eligible) return completeWithoutExecution(claim, now);

    const order = await dependencies.findOrderById(orderId);
    if (order?.status === "RECONCILIATION_REQUIRED") {
      throw new ConditionalOrderProcessingError("business_rule_failure");
    }
    if (!order || !isPendingConditionalOrder(order, event, now)) return completeWithoutExecution(claim, now);

    await Promise.all([dependencies.orderLifecycle.prepare(), dependencies.portfolio.prepare(), dependencies.positions.prepare()]);
    try {
      return await dependencies.withTransaction(async (session) => {
        now = clock();
        if (!isValidDate(now) || !isFreshExecutionEvent(event, now) || !sessionContainsInstant(sessionDecision, now)) {
          const completed = await dependencies.queue.completeClaimInTransaction(claim, isValidDate(now) ? now : new Date(), session);
          if (!completed) throw new ConditionalOrderProcessingError("processing_contention");
          return { kind: "completed_atomically" };
        }
        if (!await isCurrentCachedEvent(event, dependencies.getCachedPriceSnapshot)) {
          const completed = await dependencies.queue.completeClaimInTransaction(claim, now, session);
          if (!completed) throw new ConditionalOrderProcessingError("processing_contention");
          return { kind: "completed_atomically" };
        }
        const renewed = await dependencies.queue.renewClaimInTransaction(
          claim,
          now,
          dependencies.leaseMilliseconds,
          session,
        );
        if (!renewed) throw new ConditionalOrderProcessingError("processing_contention");

        const currentOrder = await dependencies.findOrderById(orderId, session);
        if (!currentOrder || !isPendingConditionalOrder(currentOrder, event, now)) {
          const completed = await dependencies.queue.completeClaimInTransaction(claim, now, session);
          if (!completed) throw new ConditionalOrderProcessingError("processing_contention");
          return { kind: "completed_atomically" };
        }

        const grossValue = calculateGrossExecutionValuePaise(currentOrder.quantity, event.pricePaise);
        if (!grossValue.success) throw new ConditionalOrderProcessingError("business_rule_failure");
        if (currentOrder.orderType === "LIMIT" && currentOrder.side === "BUY") {
          const reservation = calculateLimitOrderReservation(currentOrder);
          if (!reservation || reservation.kind !== "cash" || grossValue.grossValuePaise > reservation.amountPaise) {
            throw new ConditionalOrderProcessingError("business_rule_failure");
          }
          const released = await dependencies.portfolio.releaseReservedCash(currentOrder.userId, reservation.amountPaise, session);
          if (released.kind !== "updated") throw new ConditionalOrderProcessingError("business_rule_failure");
          const debited = await dependencies.portfolio.debitAvailableCash(currentOrder.userId, grossValue.grossValuePaise, session);
          if (debited.kind !== "updated") throw new ConditionalOrderProcessingError("business_rule_failure");
          const position = await dependencies.positions.addPositionForPurchase({
            userId: currentOrder.userId,
            exchange: currentOrder.exchange,
            symbol: currentOrder.symbol,
            quantity: currentOrder.quantity,
            executionPricePaise: event.pricePaise,
          }, session);
          if (!orderMutationSucceeded(position, ["created", "updated"])) {
            throw new ConditionalOrderProcessingError(position.kind === "concurrent_update" ? "processing_contention" : "business_rule_failure");
          }
        } else {
          const consumed = await dependencies.positions.consumeReservedShares({
            userId: currentOrder.userId,
            exchange: currentOrder.exchange,
            symbol: currentOrder.symbol,
            quantity: currentOrder.quantity,
          }, session);
          if (!orderMutationSucceeded(consumed, ["updated", "deleted"])) {
            throw new ConditionalOrderProcessingError(consumed.kind === "concurrent_update" ? "processing_contention" : "business_rule_failure");
          }
          const credited = await dependencies.portfolio.creditAvailableCash(currentOrder.userId, grossValue.grossValuePaise, session);
          if (credited.kind !== "updated") throw new ConditionalOrderProcessingError("business_rule_failure");
        }

        const filled = await fillPendingConditionalOrderForBackgroundProcessing(dependencies.orderLifecycle, {
          orderId,
          orderType: currentOrder.orderType,
          event,
          executedAt: now,
        }, session);
        if (filled.kind !== "filled") {
          throw new ConditionalOrderProcessingError(
            filled.kind === "concurrent_update" ? "processing_contention" : "business_rule_failure",
          );
        }
        const completed = await dependencies.queue.completeClaimInTransaction(claim, now, session);
        if (!completed) throw new ConditionalOrderProcessingError("processing_contention");
        return { kind: "completed_atomically" };
      });
    } catch (error) {
      if (error instanceof ConditionalOrderProcessingError) throw error;
      if (error instanceof MongoTransactionError && error.operationFailure instanceof ConditionalOrderProcessingError) {
        throw error.operationFailure;
      }
      if (error instanceof MongoTransactionError) throw error;
      throw new ConditionalOrderProcessingError("database_unavailable");
    }
  }

  return Object.freeze({ processClaimedOrderEvaluation });
}
import { Types, type ClientSession } from "mongoose";
import { createMarketOrderRequestFingerprint, isValidIdempotencyKey } from "../domain/order-idempotency.js";
import { validateMarketOrderRequest } from "../domain/market-order-request.js";
import { calculateGrossExecutionValuePaise } from "../domain/trade-execution.js";
import { validateOrderTransition } from "../domain/order-rules.js";
import { validateMarketDataPriceEvent } from "../domain/market-data/market-data.validation.js";
import {
  validateAggregateFillState,
  validateTradeMatchesOrder,
} from "../domain/trade-rules.js";
import type { ValidatedMarketOrderRequest } from "../domain/trading.types.js";
import { getRevalidatedMarketOrderEligibilityResult } from "./market-order-eligibility.service.js";
import {
  registerOrderLifecycleConditionalFillOperation,
  registerOrderLifecycleFillOperation,
} from "./order-lifecycle.internal.js";
import {
  Order,
  ensureOrderIndexes,
  type OrderDocument,
} from "../models/order.model.js";
import {
  ensureTradeIndexes,
  Trade,
  type TradeDocument,
} from "../models/trade.model.js";
import {
  ensureOrderIdempotencyIndexes,
  orderIdempotencyRepository,
  type IdempotencyFinalState,
  type OrderIdempotencyRecord,
} from "../models/order-idempotency.model.js";
import { withMongoTransaction } from "./mongo-transaction.service.js";
import { isActiveTransactionSession } from "./persistence-session.js";
import type { IdempotencyClaim } from "./order-idempotency.service.js";
import { createOrderNotificationEvent, type NotificationEvent } from "../domain/notifications.js";
import { notificationPersistence } from "./notification-persistence.service.js";

const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;
const REJECTION_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const INITIAL_FULL_FILL_SEQUENCE = 1;

type NewOrderFields = Readonly<{
  userId: string;
  exchange: ValidatedMarketOrderRequest["exchange"];
  symbol: string;
  side: ValidatedMarketOrderRequest["side"];
  orderType: "MARKET";
  quantity: number;
  filledQuantity: 0;
  status: "PENDING";
  idempotencyRecordId: string;
}>;

type NewTradeFields = Readonly<{
  userId: string;
  orderId: Types.ObjectId;
  fillSequence: 1;
  exchange: ValidatedMarketOrderRequest["exchange"];
  symbol: string;
  side: ValidatedMarketOrderRequest["side"];
  quantity: number;
  executionPricePaise: number;
  grossValuePaise: number;
  currency: "INR";
  providerId: string;
  providerAt: Date;
  quoteFetchedAt: Date;
  dataMode: "realtime";
  executedAt: Date;
}>;

type LifecycleIdempotencyRepository = Readonly<{
  findByIdentity: (
    userId: string,
    key: string,
    session?: ClientSession,
  ) => Promise<OrderIdempotencyRecord | null>;
  findByRecordId: (recordId: string, session?: ClientSession) => Promise<OrderIdempotencyRecord | null>;
  finalize: (
    record: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    finalState: IdempotencyFinalState,
    session?: ClientSession,
    finalizedAt?: Date,
  ) => Promise<boolean>;
}>;

type OrderLifecycleDependencies = Readonly<{
  ensureOrderIndexes: () => Promise<void>;
  ensureTradeIndexes: () => Promise<void>;
  ensureIdempotencyIndexes: () => Promise<void>;
  ensureNotificationIndexes?: () => Promise<void>;
  persistNotification?: (event: NotificationEvent, session: ClientSession) => Promise<unknown>;
  withTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
  idempotency: LifecycleIdempotencyRepository;
  createOrder: (fields: NewOrderFields, session: ClientSession) => Promise<OrderDocument>;
  findOrderForIdempotency: (
    userId: string,
    idempotencyRecordId: string,
    session: ClientSession,
  ) => Promise<OrderDocument | null>;
  findOrderById: (orderId: string, session: ClientSession) => Promise<OrderDocument | null>;
  findOrder: (orderId: string, userId: string, session: ClientSession) => Promise<OrderDocument | null>;
  transitionPendingToFilled: (
    orderId: string,
    userId: string,
    quantity: number,
    execution: NonNullable<OrderDocument["execution"]>,
    completedAt: Date,
    session: ClientSession,
    orderType?: "MARKET" | "LIMIT" | "STOP_LOSS",
  ) => Promise<boolean>;
  transitionPendingToRejected: (
    orderId: string,
    userId: string,
    rejectionCode: string,
    rejectedAt: Date,
    session: ClientSession,
  ) => Promise<boolean>;
  transitionPendingToReconciliationRequired: (
    orderId: string,
    userId: string,
    requiredAt: Date,
    session: ClientSession,
  ) => Promise<boolean>;
  createTrade: (fields: NewTradeFields, session: ClientSession) => Promise<TradeDocument>;
  now: () => Date;
}>;

export type OrderLifecycleResult =
  | { kind: "created"; orderId: string; status: "PENDING" }
  | { kind: "filled"; orderId: string; tradeId: string; filledQuantity: number }
  | { kind: "rejected"; orderId: string; rejectionCode: string }
  | { kind: "reconciliation_required"; orderId: string }
  | { kind: "already_reconciliation_required"; orderId: string }
  | { kind: "invalid_input" }
  | { kind: "invalid_execution_evidence" }
  | { kind: "claim_not_available" }
  | { kind: "order_not_found" }
  | { kind: "order_not_pending" }
  | { kind: "request_mismatch" }
  | { kind: "concurrent_update" }
  | { kind: "invalid_order_trade_consistency" }
  | { kind: "idempotency_finalize_failed" }
  | { kind: "transaction_required" }
  | { kind: "transaction_unsupported" }
  | { kind: "transaction_unavailable" }
  | { kind: "transaction_aborted" }
  | { kind: "transaction_commit_failed" }
  | { kind: "transaction_commit_unknown" }
  | { kind: "persistence_failure" };

export type OrderLifecycleExecutionResult =
  | Exclude<OrderLifecycleResult, { kind: "filled" }>
  | (Extract<OrderLifecycleResult, { kind: "filled" }> & {
      execution: NonNullable<OrderDocument["execution"]>;
    });

class LifecycleAbort extends Error {
  constructor(readonly result: OrderLifecycleResult) {
    super("Order lifecycle transaction must abort.");
    this.name = "LifecycleAbort";
  }
}

function isValidUserId(userId: unknown): userId is string {
  return typeof userId === "string" && userId.trim().length > 0 && userId.length <= 255;
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function transactionResult(error: unknown): OrderLifecycleResult {
  if (error instanceof LifecycleAbort) return error.result;
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (
      code === "transaction_required" ||
      code === "transaction_unsupported" ||
      code === "transaction_unavailable" ||
      code === "transaction_aborted" ||
      code === "transaction_commit_failed" ||
      code === "transaction_commit_unknown"
    ) return { kind: code };
  }
  return { kind: "persistence_failure" };
}

function requestMatchesOrder(request: ValidatedMarketOrderRequest, order: OrderDocument): boolean {
  return (
    request.exchange === order.exchange &&
    request.symbol === order.symbol &&
    request.side === order.side &&
    request.orderType === order.orderType &&
    request.quantity === order.quantity
  );
}

function idempotencyRecordMatchesOrder(
  record: OrderIdempotencyRecord | null,
  order: OrderDocument,
): record is OrderIdempotencyRecord {
  return Boolean(
    record &&
    record.status === "in_progress" &&
    record.userId === order.userId &&
    order.idempotencyRecordId &&
    record.recordId.toLowerCase() === order.idempotencyRecordId.toString().toLowerCase(),
  );
}

function completedIdempotencyRecordMatchesOrder(
  record: OrderIdempotencyRecord | null,
  order: OrderDocument,
): record is OrderIdempotencyRecord {
  return Boolean(
    record &&
    record.status === "completed" &&
    record.resultReference === order._id.toString() &&
    record.userId === order.userId &&
    order.idempotencyRecordId &&
    record.recordId.toLowerCase() === order.idempotencyRecordId.toString().toLowerCase(),
  );
}

async function ensureIndexes(dependencies: OrderLifecycleDependencies): Promise<void> {
  await Promise.all([
    dependencies.ensureOrderIndexes(),
    dependencies.ensureTradeIndexes(),
    dependencies.ensureIdempotencyIndexes(),
    dependencies.ensureNotificationIndexes?.(),
  ]);
}

export function createOrderLifecycleService(dependencies: OrderLifecycleDependencies) {
  let indexInitialization: Promise<void> | null = null;
  let indexesReady = false;

  function prepareIndexes(): Promise<void> {
    indexInitialization ??= ensureIndexes(dependencies).then(() => {
      indexesReady = true;
    }).catch(() => {
      indexInitialization = null;
      throw new Error("Order lifecycle indexes are unavailable.");
    });
    return indexInitialization;
  }

  async function createPendingOrderInTransaction(
    input: {
      userId: unknown;
      request: unknown;
      claim: IdempotencyClaim;
    },
    session: ClientSession,
  ): Promise<OrderLifecycleResult> {
    if (!isActiveTransactionSession(session)) return { kind: "transaction_required" };
    if (!indexesReady) return { kind: "persistence_failure" };
    if (!isValidUserId(input.userId)) return { kind: "invalid_input" };
    const requestValidation = validateMarketOrderRequest(input.request);
    if (!requestValidation.success) return { kind: "invalid_input" };
    const request = requestValidation.request;
    const claim = input.claim;
    if (
      !claim ||
      claim.userId !== input.userId ||
      !isValidIdempotencyKey(claim.idempotencyKey) ||
      typeof claim.recordId !== "string" ||
      !OBJECT_ID_PATTERN.test(claim.recordId) ||
      typeof claim.requestFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(claim.requestFingerprint) ||
      claim.requestFingerprint !== createMarketOrderRequestFingerprint(input.userId, request)
    ) return { kind: "invalid_input" };

    const record = await dependencies.idempotency.findByIdentity(
      input.userId,
      claim.idempotencyKey,
      session,
    );
    if (
      !record ||
      record.status !== "in_progress" ||
      record.recordId.toLowerCase() !== claim.recordId.toLowerCase() ||
      record.requestFingerprint !== claim.requestFingerprint ||
      record.attemptToken !== claim.attemptToken
    ) return { kind: "claim_not_available" };

    const existingOrder = await dependencies.findOrderForIdempotency(
      input.userId,
      claim.recordId,
      session,
    );
    if (existingOrder) return { kind: "claim_not_available" };

    const order = await dependencies.createOrder({
      userId: input.userId,
      exchange: request.exchange,
      symbol: request.symbol,
      side: request.side,
      orderType: "MARKET",
      quantity: request.quantity,
      filledQuantity: 0,
      status: "PENDING",
      idempotencyRecordId: claim.recordId,
    }, session);
    return { kind: "created", orderId: order._id.toString(), status: "PENDING" };
  }

  async function createPendingOrder(input: {
    userId: unknown;
    request: unknown;
    claim: IdempotencyClaim;
  }): Promise<OrderLifecycleResult> {
    try {
      await prepareIndexes();
      return await dependencies.withTransaction(async (session) => {
        const result = await createPendingOrderInTransaction(input, session);
        if (result.kind === "transaction_required") throw new LifecycleAbort(result);
        return result;
      });
    } catch (error) {
      return transactionResult(error);
    }
  }

  async function fillPendingOrderInTransaction(input: {
    userId: unknown;
    orderId: unknown;
    eligibility: unknown;
  }, session: ClientSession): Promise<OrderLifecycleExecutionResult> {
    if (!isActiveTransactionSession(session)) return { kind: "transaction_required" };
    if (!indexesReady) return { kind: "persistence_failure" };
    if (
      !isValidUserId(input.userId) ||
      typeof input.orderId !== "string" ||
      !OBJECT_ID_PATTERN.test(input.orderId)
    ) return { kind: "invalid_input" };
    const eligibility = getRevalidatedMarketOrderEligibilityResult(input.eligibility);
    if (!eligibility) return { kind: "invalid_execution_evidence" };
    const requestValidation = validateMarketOrderRequest(eligibility.request);
    if (!requestValidation.success) return { kind: "invalid_execution_evidence" };

    const order = await dependencies.findOrder(input.orderId, input.userId, session);
    if (!order) return { kind: "order_not_found" };
    if (!requestMatchesOrder(requestValidation.request, order)) return { kind: "request_mismatch" };
    if (order.status !== "PENDING" || order.filledQuantity !== 0 || order.orderType !== "MARKET") {
      return { kind: "order_not_pending" };
    }

    const idempotencyRecord = order.idempotencyRecordId
      ? await dependencies.idempotency.findByRecordId(order.idempotencyRecordId.toString(), session)
      : null;
    if (!idempotencyRecordMatchesOrder(idempotencyRecord, order)) return { kind: "claim_not_available" };

    const executedAt = dependencies.now();
    const executionEligibility = getRevalidatedMarketOrderEligibilityResult(input.eligibility, executedAt);
    if (!executionEligibility) return { kind: "invalid_execution_evidence" };
    const quote = executionEligibility.quote;
    if (
      quote.exchange !== order.exchange ||
      quote.symbol !== order.symbol ||
      !isValidDate(quote.fetchedAt)
    ) return { kind: "invalid_execution_evidence" };
    if (!isValidDate(executedAt) || executedAt.getTime() < quote.fetchedAt.getTime()) {
      return { kind: "invalid_execution_evidence" };
    }

    const transition = validateOrderTransition({
      currentStatus: order.status,
      nextStatus: "FILLED",
      orderedQuantity: order.quantity,
      currentFilledQuantity: order.filledQuantity,
      nextFilledQuantity: order.quantity,
    });
    if (!transition.success) return { kind: "order_not_pending" };

    const execution = {
      executionPricePaise: quote.lastTradedPricePaise,
      currency: "INR" as const,
      providerId: quote.providerId,
      providerAt: quote.providerAt,
      quoteFetchedAt: quote.fetchedAt,
      dataMode: "realtime" as const,
      executedAt,
    };
    const grossValue = calculateGrossExecutionValuePaise(order.quantity, execution.executionPricePaise);
    if (!grossValue.success) return { kind: "invalid_execution_evidence" };

    const tradeFields: NewTradeFields = {
      userId: order.userId,
      orderId: order._id,
      fillSequence: INITIAL_FULL_FILL_SEQUENCE,
      exchange: order.exchange,
      symbol: order.symbol,
      side: order.side,
      quantity: order.quantity,
      executionPricePaise: execution.executionPricePaise,
      grossValuePaise: grossValue.grossValuePaise,
      currency: execution.currency,
      providerId: execution.providerId,
      providerAt: execution.providerAt,
      quoteFetchedAt: execution.quoteFetchedAt,
      dataMode: execution.dataMode,
      executedAt,
    };

    const matchesOrder = validateTradeMatchesOrder(order, tradeFields);
    const aggregateFill = validateAggregateFillState({
      orderedQuantity: order.quantity,
      aggregateFilledQuantity: tradeFields.quantity,
      recordedFilledQuantity: order.quantity,
      status: "FILLED",
    });
    if (!matchesOrder.success || !aggregateFill.success || tradeFields.quantity !== order.quantity) {
      return { kind: "invalid_order_trade_consistency" };
    }

    const updated = await dependencies.transitionPendingToFilled(
      input.orderId,
      input.userId,
      order.quantity,
      execution,
      executedAt,
      session,
      "MARKET",
    );
    if (!updated) return { kind: "concurrent_update" };

    const trade = await dependencies.createTrade(tradeFields, session);
    const finalized = await dependencies.idempotency.finalize(
      {
        recordId: idempotencyRecord.recordId,
        userId: idempotencyRecord.userId,
        requestFingerprint: idempotencyRecord.requestFingerprint,
        attemptToken: idempotencyRecord.attemptToken,
      },
      { status: "completed", resultReference: input.orderId },
      session,
      executedAt,
    );
    if (!finalized) return { kind: "idempotency_finalize_failed" };
    await dependencies.persistNotification?.(createOrderNotificationEvent({
      userId: order.userId,
      orderId: order._id.toString(),
      exchange: order.exchange,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      quantity: trade.quantity,
      eventType: "ORDER_FILLED",
      occurredAt: executedAt,
      sourceId: trade._id.toString(),
    }), session);
    return {
      kind: "filled",
      orderId: input.orderId,
      tradeId: trade._id.toString(),
      filledQuantity: order.quantity,
      execution,
    };
  }

  async function fillPendingConditionalOrderInTransaction(input: {
    orderId: unknown;
    orderType: unknown;
    event: unknown;
    executedAt: unknown;
  }, session: ClientSession): Promise<OrderLifecycleExecutionResult> {
    if (!isActiveTransactionSession(session)) return { kind: "transaction_required" };
    if (!indexesReady) return { kind: "persistence_failure" };
    const validatedEvent = validateMarketDataPriceEvent(input.event);
    if (typeof input.orderId !== "string" || !OBJECT_ID_PATTERN.test(input.orderId) ||
      (input.orderType !== "LIMIT" && input.orderType !== "STOP_LOSS") ||
      !validatedEvent.success || validatedEvent.event.dataMode !== "realtime" ||
      !isValidDate(input.executedAt) ||
      validatedEvent.event.receivedAt.getTime() > input.executedAt.getTime()) {
      return { kind: "invalid_execution_evidence" };
    }
    const event = validatedEvent.event;

    const orderForIdentity = await dependencies.findOrderById(input.orderId, session);
    if (!orderForIdentity) return { kind: "order_not_found" };
    const order = await dependencies.findOrder(input.orderId, orderForIdentity.userId, session);
    if (!order) return { kind: "order_not_found" };
    if (order.status !== "PENDING" || order.filledQuantity !== 0 || order.orderType !== input.orderType) {
      return { kind: "order_not_pending" };
    }
    const pricePaise = event.pricePaise;
    const limitEligible = order.orderType === "LIMIT" && order.limitPricePaise !== undefined &&
      (order.side === "BUY" ? pricePaise <= order.limitPricePaise : pricePaise >= order.limitPricePaise);
    const stopLossEligible = order.orderType === "STOP_LOSS" && order.side === "SELL" &&
      order.stopPricePaise !== undefined && pricePaise <= order.stopPricePaise;
    if (order.bracketRole !== undefined || order.bracketId !== undefined || order.bracketActive !== undefined ||
      order.bracketTakeProfitOrderId !== undefined || order.bracketStopLossOrderId !== undefined ||
      order.bracketParentOrderId !== undefined || order.bracketOcoPeerOrderId !== undefined ||
      order.exchange !== event.instrument.exchange || order.symbol !== event.instrument.symbol ||
      (!limitEligible && !stopLossEligible) ||
      (order.expiresAt !== undefined && order.expiresAt.getTime() <= input.executedAt.getTime())) {
      return { kind: "request_mismatch" };
    }

    const idempotencyRecord = order.idempotencyRecordId
      ? await dependencies.idempotency.findByRecordId(order.idempotencyRecordId.toString(), session)
      : null;
    if (!completedIdempotencyRecordMatchesOrder(idempotencyRecord, order)) return { kind: "claim_not_available" };
    const transition = validateOrderTransition({
      currentStatus: order.status,
      nextStatus: "FILLED",
      orderedQuantity: order.quantity,
      currentFilledQuantity: order.filledQuantity,
      nextFilledQuantity: order.quantity,
    });
    if (!transition.success) return { kind: "order_not_pending" };

    const execution: NonNullable<OrderDocument["execution"]> = {
      executionPricePaise: pricePaise,
      currency: "INR",
      providerId: event.providerId,
      providerAt: event.providerAt,
      quoteFetchedAt: event.receivedAt,
      dataMode: "realtime",
      executedAt: input.executedAt,
    };
    const grossValue = calculateGrossExecutionValuePaise(order.quantity, execution.executionPricePaise);
    if (!grossValue.success) return { kind: "invalid_execution_evidence" };
    const tradeFields: NewTradeFields = {
      userId: order.userId,
      orderId: order._id,
      fillSequence: INITIAL_FULL_FILL_SEQUENCE,
      exchange: order.exchange,
      symbol: order.symbol,
      side: order.side,
      quantity: order.quantity,
      executionPricePaise: execution.executionPricePaise,
      grossValuePaise: grossValue.grossValuePaise,
      currency: "INR",
      providerId: execution.providerId,
      providerAt: execution.providerAt,
      quoteFetchedAt: execution.quoteFetchedAt,
      dataMode: "realtime",
      executedAt: execution.executedAt,
    };
    const matchesOrder = validateTradeMatchesOrder(order, tradeFields);
    const aggregateFill = validateAggregateFillState({
      orderedQuantity: order.quantity,
      aggregateFilledQuantity: tradeFields.quantity,
      recordedFilledQuantity: order.quantity,
      status: "FILLED",
    });
    if (!matchesOrder.success || !aggregateFill.success || tradeFields.quantity !== order.quantity) {
      return { kind: "invalid_order_trade_consistency" };
    }

    const updated = await dependencies.transitionPendingToFilled(
      input.orderId,
      order.userId,
      order.quantity,
      execution,
      execution.executedAt,
      session,
      order.orderType,
    );
    if (!updated) return { kind: "concurrent_update" };
    const trade = await dependencies.createTrade(tradeFields, session);
    await dependencies.persistNotification?.(createOrderNotificationEvent({
      userId: order.userId,
      orderId: order._id.toString(),
      exchange: order.exchange,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      quantity: trade.quantity,
      eventType: "ORDER_FILLED",
      occurredAt: execution.executedAt,
      sourceId: trade._id.toString(),
    }), session);
    return {
      kind: "filled",
      orderId: input.orderId,
      tradeId: trade._id.toString(),
      filledQuantity: order.quantity,
      execution,
    };
  }


  async function rejectPendingOrderInTransaction(input: {
    userId: unknown;
    orderId: unknown;
    rejectionCode: unknown;
  }, session: ClientSession): Promise<OrderLifecycleResult> {
    if (!isActiveTransactionSession(session)) return { kind: "transaction_required" };
    if (!indexesReady) return { kind: "persistence_failure" };
    if (
      !isValidUserId(input.userId) ||
      typeof input.orderId !== "string" ||
      !OBJECT_ID_PATTERN.test(input.orderId) ||
      typeof input.rejectionCode !== "string" ||
      !REJECTION_CODE_PATTERN.test(input.rejectionCode)
    ) return { kind: "invalid_input" };

    const order = await dependencies.findOrder(input.orderId, input.userId, session);
    if (!order) return { kind: "order_not_found" };
    if (order.status !== "PENDING" || order.filledQuantity !== 0 || order.orderType !== "MARKET") {
      return { kind: "order_not_pending" };
    }

    const idempotencyRecord = order.idempotencyRecordId
      ? await dependencies.idempotency.findByRecordId(order.idempotencyRecordId.toString(), session)
      : null;
    if (!idempotencyRecordMatchesOrder(idempotencyRecord, order)) return { kind: "claim_not_available" };

    const transition = validateOrderTransition({
      currentStatus: order.status,
      nextStatus: "REJECTED",
      orderedQuantity: order.quantity,
      currentFilledQuantity: order.filledQuantity,
      nextFilledQuantity: 0,
    });
    if (!transition.success) return { kind: "order_not_pending" };

    const rejectedAt = dependencies.now();
    if (!isValidDate(rejectedAt)) return { kind: "persistence_failure" };
    const updated = await dependencies.transitionPendingToRejected(
      input.orderId,
      input.userId,
      input.rejectionCode,
      rejectedAt,
      session,
    );
    if (!updated) return { kind: "concurrent_update" };

    const finalized = await dependencies.idempotency.finalize(
      {
        recordId: idempotencyRecord.recordId,
        userId: idempotencyRecord.userId,
        requestFingerprint: idempotencyRecord.requestFingerprint,
        attemptToken: idempotencyRecord.attemptToken,
      },
      { status: "rejected", rejectionCode: input.rejectionCode },
      session,
      rejectedAt,
    );
    if (!finalized) return { kind: "idempotency_finalize_failed" };
    await dependencies.persistNotification?.(createOrderNotificationEvent({
      userId: order.userId,
      orderId: order._id.toString(),
      exchange: order.exchange,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      quantity: order.quantity,
      eventType: "ORDER_REJECTED",
      occurredAt: rejectedAt,
    }), session);
    return {
      kind: "rejected",
      orderId: input.orderId,
      rejectionCode: input.rejectionCode,
    };
  }

  async function rejectClaimedOrderInTransaction(input: {
    userId: unknown;
    request: unknown;
    claim: IdempotencyClaim;
    rejectionCode: unknown;
  }, session: ClientSession): Promise<OrderLifecycleResult> {
    if (typeof input.rejectionCode !== "string" || !REJECTION_CODE_PATTERN.test(input.rejectionCode)) {
      return { kind: "invalid_input" };
    }
    const created = await createPendingOrderInTransaction(input, session);
    if (created.kind !== "created") return created;
    return rejectPendingOrderInTransaction({
      userId: input.userId,
      orderId: created.orderId,
      rejectionCode: input.rejectionCode,
    }, session);
  }

  async function markConditionalOrderForReconciliationInTransaction(
    orderId: unknown,
    session: ClientSession,
  ): Promise<OrderLifecycleResult> {
    if (!isActiveTransactionSession(session)) return { kind: "transaction_required" };
    if (!indexesReady) return { kind: "persistence_failure" };
    if (typeof orderId !== "string" || !OBJECT_ID_PATTERN.test(orderId)) return { kind: "invalid_input" };

    const order = await dependencies.findOrderById(orderId, session);
    if (!order) return { kind: "order_not_found" };
    if (order.status === "RECONCILIATION_REQUIRED") {
      return { kind: "already_reconciliation_required", orderId };
    }
    if (
      order.status !== "PENDING" || order.filledQuantity !== 0 ||
      (order.orderType !== "LIMIT" && order.orderType !== "STOP_LOSS") ||
      order.bracketRole !== undefined || order.bracketId !== undefined ||
      order.bracketActive !== undefined || order.bracketParentOrderId !== undefined ||
      order.bracketOcoPeerOrderId !== undefined ||
      order.bracketTakeProfitOrderId !== undefined || order.bracketStopLossOrderId !== undefined
    ) return { kind: "order_not_pending" };

    const transition = validateOrderTransition({
      currentStatus: order.status,
      nextStatus: "RECONCILIATION_REQUIRED",
      orderedQuantity: order.quantity,
      currentFilledQuantity: order.filledQuantity,
      nextFilledQuantity: 0,
    });
    if (!transition.success) return { kind: "order_not_pending" };
    const requiredAt = dependencies.now();
    if (!isValidDate(requiredAt)) return { kind: "persistence_failure" };
    const updated = await dependencies.transitionPendingToReconciliationRequired(
      orderId,
      order.userId,
      requiredAt,
      session,
    );
    return updated ? { kind: "reconciliation_required", orderId } : { kind: "concurrent_update" };
  }

  async function markConditionalOrderForReconciliation(orderId: unknown): Promise<OrderLifecycleResult> {
    try {
      await prepareIndexes();
      return await dependencies.withTransaction((session) =>
        markConditionalOrderForReconciliationInTransaction(orderId, session),
      );
    } catch (error) {
      return transactionResult(error);
    }
  }

  async function rejectPendingOrder(input: {
    userId: unknown;
    orderId: unknown;
    rejectionCode: unknown;
  }): Promise<OrderLifecycleResult> {
    let abortResult: OrderLifecycleResult | undefined;
    try {
      await prepareIndexes();
      return await dependencies.withTransaction(async (session) => {
        const result = await rejectPendingOrderInTransaction(input, session);
        if (result.kind === "transaction_required" || result.kind === "idempotency_finalize_failed") {
          abortResult = result;
          throw new LifecycleAbort(result);
        }
        return result;
      });
    } catch (error) {
      return abortResult ?? transactionResult(error);
    }
  }

  const service = Object.freeze({
    prepare: prepareIndexes,
    createPendingOrder,
    createPendingOrderInTransaction,
    rejectPendingOrder,
    rejectPendingOrderInTransaction,
    rejectClaimedOrderInTransaction,
    markConditionalOrderForReconciliation,
    markConditionalOrderForReconciliationInTransaction,
  });
  registerOrderLifecycleFillOperation(service, fillPendingOrderInTransaction);
  registerOrderLifecycleConditionalFillOperation(service, fillPendingConditionalOrderInTransaction);
  return service;
}

export const orderLifecycle = createOrderLifecycleService({
  ensureOrderIndexes,
  ensureTradeIndexes,
  ensureIdempotencyIndexes: ensureOrderIdempotencyIndexes,
  ensureNotificationIndexes: notificationPersistence.prepare,
  persistNotification: notificationPersistence.createEventInTransaction,
  withTransaction: withMongoTransaction,
  idempotency: orderIdempotencyRepository,
  createOrder: async (fields, session) => {
    const [order] = await Order.create([fields], { session });
    return order;
  },
  findOrderForIdempotency: (userId, idempotencyRecordId, session) =>
    Order.findOne({ userId, idempotencyRecordId: new Types.ObjectId(idempotencyRecordId) })
      .session(session)
      .exec(),
  findOrderById: (orderId, session) => Order.findById(orderId).session(session).exec(),
  findOrder: (orderId, userId, session) =>
    Order.findOne({ _id: new Types.ObjectId(orderId), userId }).session(session).exec(),
  transitionPendingToFilled: async (orderId, userId, quantity, execution, completedAt, session, orderType = "MARKET") => {
    const result = await Order.updateOne(
      {
        _id: new Types.ObjectId(orderId),
        userId,
        orderType,
        bracketRole: { $exists: false },
        bracketId: { $exists: false },
        bracketTakeProfitOrderId: { $exists: false },
        bracketStopLossOrderId: { $exists: false },
        bracketParentOrderId: { $exists: false },
        bracketOcoPeerOrderId: { $exists: false },
        bracketActive: { $exists: false },
        status: "PENDING",
        filledQuantity: 0,
      },
      { $set: { status: "FILLED", filledQuantity: quantity, execution, completedAt } },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 1;
  },
  transitionPendingToRejected: async (orderId, userId, rejectionCode, rejectedAt, session) => {
    const result = await Order.updateOne(
      { _id: new Types.ObjectId(orderId), userId, status: "PENDING", filledQuantity: 0 },
      { $set: { status: "REJECTED", rejectionCode, rejectedAt } },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 1;
  },
  transitionPendingToReconciliationRequired: async (orderId, userId, requiredAt, session) => {
    const result = await Order.updateOne(
      {
        _id: new Types.ObjectId(orderId),
        userId,
        orderType: { $in: ["LIMIT", "STOP_LOSS"] },
        bracketRole: { $exists: false },
        bracketId: { $exists: false },
        bracketTakeProfitOrderId: { $exists: false },
        bracketStopLossOrderId: { $exists: false },
        bracketParentOrderId: { $exists: false },
        bracketOcoPeerOrderId: { $exists: false },
        bracketActive: { $exists: false },
        status: "PENDING",
        filledQuantity: 0,
      },
      { $set: { status: "RECONCILIATION_REQUIRED", reconciliationRequiredAt: requiredAt } },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 1;
  },
  createTrade: async (fields, session) => {
    const [trade] = await Trade.create([fields], { session });
    return trade;
  },
  now: () => new Date(),
});
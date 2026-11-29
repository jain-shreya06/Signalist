import { Types, type ClientSession } from "mongoose";
import { validateBracketOrderRequest } from "../domain/bracket-order-request.js";
import {
  calculateLimitOrderNotionalPaise,
  validateLimitOrderRequest,
  type ValidatedLimitOrderRequest,
} from "../domain/limit-order-request.js";
import { validateStopLossOrderRequest } from "../domain/stop-loss-order-request.js";
import { calculateStopLossReservation } from "../domain/stop-loss-order-rules.js";
import { calculateLimitOrderReservation, validatePendingOrderTransition } from "../domain/limit-order-rules.js";
import { isValidIdempotencyKey } from "../domain/order-idempotency.js";
import type { Order } from "../domain/trading.types.js";
import { isNonBlankString } from "../domain/trading-validation.js";
import type { OrderDocument } from "../models/order.model.js";
import type { OrderIdempotencyRecord } from "../models/order-idempotency.model.js";
import type { IdempotencyClaim, IdempotencyClaimResult, IdempotencyFinalizationResult } from "./order-idempotency.service.js";
import { MongoTransactionError } from "./mongo-transaction.service.js";
import { createOrderNotificationEvent, type NotificationEvent, type NotificationEventType } from "../domain/notifications.js";

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

type NewLimitOrderFields = Readonly<{
  _id?: Types.ObjectId;
  userId: string;
  exchange: ValidatedLimitOrderRequest["exchange"];
  symbol: string;
  side: ValidatedLimitOrderRequest["side"];
  orderType: "LIMIT" | "STOP_LOSS";
  quantity: number;
  filledQuantity: 0;
  limitPricePaise?: number;
  stopPricePaise?: number;
  status: "PENDING";
  idempotencyRecordId?: string;
  expiresAt?: Date;
  bracketId?: Types.ObjectId;
  bracketRole?: "ENTRY" | "TAKE_PROFIT" | "STOP_LOSS";
  bracketTakeProfitOrderId?: Types.ObjectId;
  bracketStopLossOrderId?: Types.ObjectId;
  bracketParentOrderId?: Types.ObjectId;
  bracketOcoPeerOrderId?: Types.ObjectId;
  bracketActive?: false;
}>;

export type BracketOrderGroup = Readonly<{
  bracketId: string;
  entryOrder: OrderDocument;
  takeProfitOrder: OrderDocument;
  stopLossOrder: OrderDocument;
}>;

type ExpiryQuery = Readonly<{ orderId?: string }>;

type LimitOrderDependencies = Readonly<{
  ensureOrderIndexes: () => Promise<void>;
  ensureIdempotencyIndexes: () => Promise<void>;
  ensureNotificationIndexes?: () => Promise<void>;
  persistNotification?: (event: NotificationEvent, session: ClientSession) => Promise<unknown>;
  prepareReservations: () => Promise<void>;
  withTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
  initializePortfolio: (userId: string) => Promise<unknown>;
  claimIdempotency: (userId: string, key: string, request: unknown) => Promise<IdempotencyClaimResult>;
  startClaimHeartbeat?: (claim: IdempotencyClaim) => () => void;
  makeClaimRetryable?: (claim: IdempotencyClaim) => Promise<IdempotencyFinalizationResult>;
  markClaimUncertain?: (claim: IdempotencyClaim) => Promise<IdempotencyFinalizationResult>;
  findIdempotencyByIdentity: (userId: string, key: string, session: ClientSession) => Promise<OrderIdempotencyRecord | null>;
  markCompleted: (claim: IdempotencyClaim, reference: string, session: ClientSession) => Promise<IdempotencyFinalizationResult>;
  markRejected: (claim: IdempotencyClaim, code: string, session: ClientSession) => Promise<IdempotencyFinalizationResult>;
  createOrder: (fields: NewLimitOrderFields, session: ClientSession) => Promise<OrderDocument>;
  findOrder: (orderId: string, userId: string, session?: ClientSession) => Promise<OrderDocument | null>;
  findOrderById?: (orderId: string) => Promise<OrderDocument | null>;
  prepareBackgroundQueue?: () => Promise<void>;
  enqueueOrderExpiryInTransaction?: (orderId: string, scheduledAt: Date, session: ClientSession) => Promise<void>;
  findOrderForIdempotency: (userId: string, recordId: string, session: ClientSession) => Promise<OrderDocument | null>;
  listOrders: (userId: string) => Promise<OrderDocument[]>;
  findExpiredOrders: (userId: string, now: Date, query?: ExpiryQuery, session?: ClientSession) => Promise<OrderDocument[]>;
  transitionPending: (
    orderId: string,
    userId: string,
    status: "CANCELLED" | "EXPIRED",
    at: Date,
    session: ClientSession,
  ) => Promise<boolean>;
  transitionInactiveBracketChildren: (input: {
    userId: string;
    bracketId: Types.ObjectId;
    parentOrderId: string;
    takeProfitOrderId: Types.ObjectId;
    stopLossOrderId: Types.ObjectId;
    status: "CANCELLED" | "EXPIRED";
    at: Date;
  }, session: ClientSession) => Promise<boolean>;
  reserveCash: (userId: string, amountPaise: number, session: ClientSession) => Promise<{ kind: string }>;
  releaseCash: (userId: string, amountPaise: number, session: ClientSession) => Promise<{ kind: string }>;
  reserveShares: (input: { userId: string; exchange: string; symbol: string; quantity: number }, session: ClientSession) => Promise<{ kind: string }>;
  releaseShares: (input: { userId: string; exchange: string; symbol: string; quantity: number }, session: ClientSession) => Promise<{ kind: string }>;
  now: () => Date;
}>;

export type LimitOrderOperationResult =
  | { kind: "created" | "replayed" | "cancelled"; order: OrderDocument }
  | { kind: "bracket_created" | "bracket_replayed"; bracket: BracketOrderGroup }
  | { kind: "rejected"; reason: string; replayed?: boolean }
  | { kind: "in_progress" | "idempotency_conflict" | "invalid_user" | "invalid_key" | "invalid_request" }
  | { kind: "not_found" | "not_cancellable" | "expired" }
  | { kind: "transaction_unsupported" | "transaction_unavailable" | "transaction_aborted" | "transaction_commit_failed" | "transaction_commit_unknown" }
  | { kind: "unavailable" };

export type LimitOrderService = Readonly<{
  create: (input: { userId: unknown; idempotencyKey: unknown; request: unknown }) => Promise<LimitOrderOperationResult>;
  createStopLoss: (input: { userId: unknown; idempotencyKey: unknown; request: unknown }) => Promise<LimitOrderOperationResult>;
  createBracket: (input: { userId: unknown; idempotencyKey: unknown; request: unknown }) => Promise<LimitOrderOperationResult>;
  list: (userId: unknown) => Promise<{ kind: "listed"; orders: OrderDocument[] } | LimitOrderOperationResult>;
  get: (userId: unknown, orderId: unknown) => Promise<{ kind: "found"; order: OrderDocument } | LimitOrderOperationResult>;
  getBracket: (userId: unknown, bracketId: unknown) => Promise<{ kind: "bracket_found"; bracket: BracketOrderGroup } | LimitOrderOperationResult>;
  cancel: (userId: unknown, orderId: unknown) => Promise<LimitOrderOperationResult>;
  refreshExpiredOrders: (userId: unknown) => Promise<{ kind: "processed" } | LimitOrderOperationResult>;
  processExpiryJob: (orderId: unknown) => Promise<{ kind: "processed" } | LimitOrderOperationResult>;
  expirePendingOrdersInTransaction: (userId: string, session: ClientSession) => Promise<void>;
}>;

class LimitOrderAbort extends Error {
  constructor(readonly result: LimitOrderOperationResult) {
    super("Limit-order transaction must abort.");
    this.name = "LimitOrderAbort";
  }
}

function isValidUserId(value: unknown): value is string {
  return isNonBlankString(value) && value.length <= 255;
}

function isValidObjectId(value: unknown): value is string {
  return typeof value === "string" && OBJECT_ID_PATTERN.test(value);
}

function transactionFailure(error: unknown): LimitOrderOperationResult {
  if (error instanceof LimitOrderAbort) return error.result;
  if (error instanceof MongoTransactionError) return { kind: error.code };
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (
      code === "transaction_unsupported" || code === "transaction_unavailable" ||
      code === "transaction_aborted" || code === "transaction_commit_failed" ||
      code === "transaction_commit_unknown"
    ) return { kind: code };
  }
  return { kind: "unavailable" };
}

function reservationFor(order: OrderDocument) {
  if (order.orderType === "STOP_LOSS") {
    return calculateStopLossReservation(order as Pick<Order, "side" | "quantity">);
  }
  return calculateLimitOrderReservation(order as Pick<Order, "side" | "quantity" | "limitPricePaise">);
}

export function createLimitOrderService(dependencies: LimitOrderDependencies): LimitOrderService {
  let preparation: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    preparation ??= Promise.all([
      dependencies.ensureOrderIndexes(),
      dependencies.ensureIdempotencyIndexes(),
      dependencies.prepareReservations(),
      dependencies.ensureNotificationIndexes?.(),
      dependencies.prepareBackgroundQueue?.(),
    ]).then(() => undefined).catch((error: unknown) => {
      preparation = null;
      throw error;
    });
    await preparation;
  }

  async function persistOrderNotification(
    order: OrderDocument,
    eventType: Extract<NotificationEventType, "ORDER_PLACED" | "ORDER_CANCELLED" | "ORDER_EXPIRED">,
    occurredAt: Date,
    session: ClientSession,
    orderType: "MARKET" | "LIMIT" | "STOP_LOSS" | "BRACKET" = order.orderType,
  ): Promise<void> {
    if (!dependencies.persistNotification) return;
    await dependencies.persistNotification(createOrderNotificationEvent({
      userId: order.userId,
      orderId: order._id.toString(),
      exchange: order.exchange,
      symbol: order.symbol,
      side: order.side,
      orderType,
      quantity: order.quantity,
      eventType,
      occurredAt,
    }), session);
  }

  async function releaseReservation(order: OrderDocument, session: ClientSession): Promise<void> {
    const reservation = reservationFor(order);
    if (!reservation) throw new Error("Persisted limit-order reservation is invalid.");
    const result = reservation.kind === "cash"
      ? await dependencies.releaseCash(order.userId, reservation.amountPaise, session)
      : await dependencies.releaseShares({
          userId: order.userId,
          exchange: order.exchange,
          symbol: order.symbol,
          quantity: reservation.quantity,
        }, session);
    if (result.kind !== "updated") throw new Error("Limit-order reservation could not be released.");
  }

  async function expirePendingOrdersInTransaction(
    userId: string,
    session: ClientSession,
    query?: ExpiryQuery,
    at: Date = dependencies.now(),
  ): Promise<void> {
    const currentDue = await dependencies.findExpiredOrders(userId, at, query, session);
    for (const order of currentDue) {
      const transition = validatePendingOrderTransition(order, "EXPIRED", at);
      if (!transition.success) throw new Error("Expired order state is invalid.");
      const transitioned = await dependencies.transitionPending(order._id.toString(), userId, "EXPIRED", at, session);
      if (!transitioned) throw new Error("Expired order changed concurrently.");
      if (order.bracketRole === "ENTRY") {
        if (
          !order.bracketId || !order.bracketTakeProfitOrderId || !order.bracketStopLossOrderId ||
          !await dependencies.transitionInactiveBracketChildren({
            userId,
            bracketId: order.bracketId,
            parentOrderId: order._id.toString(),
            takeProfitOrderId: order.bracketTakeProfitOrderId,
            stopLossOrderId: order.bracketStopLossOrderId,
            status: "EXPIRED",
            at,
          }, session)
        ) throw new Error("Inactive bracket children could not be expired atomically.");
      }
      await releaseReservation(order, session);
      await persistOrderNotification(order, "ORDER_EXPIRED", at, session, order.bracketRole === "ENTRY" ? "BRACKET" : order.orderType);
    }
  }

  async function processExpired(userId: string, query?: ExpiryQuery): Promise<void> {
    const at = dependencies.now();
    const due = await dependencies.findExpiredOrders(userId, at, query);
    if (due.length === 0) return;
    await dependencies.withTransaction((session) => expirePendingOrdersInTransaction(userId, session, query, at));
  }

  async function refreshExpiredOrders(userId: unknown): Promise<{ kind: "processed" } | LimitOrderOperationResult> {
    if (!isValidUserId(userId)) return { kind: "invalid_user" };
    try {
      await prepare();
      await processExpired(userId);
      return { kind: "processed" };
    } catch (error) {
      return transactionFailure(error);
    }
  }

  async function processExpiryJob(orderId: unknown): Promise<{ kind: "processed" } | LimitOrderOperationResult> {
    if (!isValidObjectId(orderId) || !dependencies.findOrderById) return { kind: "invalid_request" };
    try {
      await prepare();
      const order = await dependencies.findOrderById(orderId);
      if (!order || order.status !== "PENDING" || (order.orderType !== "LIMIT" && order.orderType !== "STOP_LOSS") ||
        !order.expiresAt || order.expiresAt.getTime() > dependencies.now().getTime()) {
        return { kind: "processed" };
      }
      await processExpired(order.userId, { orderId });
      return { kind: "processed" };
    } catch (error) {
      return transactionFailure(error);
    }
  }

  async function createForOrderType(
    input: { userId: unknown; idempotencyKey: unknown; request: unknown },
    orderType: "LIMIT" | "STOP_LOSS",
  ): Promise<LimitOrderOperationResult> {
    if (!isValidUserId(input.userId)) return { kind: "invalid_user" };
    if (!isValidIdempotencyKey(input.idempotencyKey)) return { kind: "invalid_key" };
    const now = dependencies.now();
    let validation = orderType === "LIMIT"
      ? validateLimitOrderRequest(input.request, now)
      : validateStopLossOrderRequest(input.request, now);
    let expiryAlreadyPast = false;
    if (!validation.success) {
      if (validation.error !== "expiry_not_future") return { kind: "invalid_request" };
      validation = orderType === "LIMIT"
        ? validateLimitOrderRequest(input.request, new Date(0))
        : validateStopLossOrderRequest(input.request, new Date(0));
      if (!validation.success) return { kind: "invalid_request" };
      expiryAlreadyPast = true;
    }
    const request = validation.request;

    try {
      await Promise.all([prepare(), dependencies.initializePortfolio(input.userId)]);
    } catch {
      return { kind: "unavailable" };
    }

    let claimResult: IdempotencyClaimResult;
    try {
      claimResult = await dependencies.claimIdempotency(input.userId, input.idempotencyKey, request);
    } catch {
      return { kind: "unavailable" };
    }
    if (claimResult.kind === "in_progress") return { kind: "in_progress" };
    if (claimResult.kind === "idempotency_conflict") return { kind: "idempotency_conflict" };
    if (claimResult.kind === "invalid_idempotency_key") return { kind: "invalid_key" };
    if (claimResult.kind === "invalid_authenticated_user") return { kind: "invalid_user" };
    if (claimResult.kind === "invalid_market_order_request") return { kind: "invalid_request" };
    if (claimResult.kind === "persistence_failure" || claimResult.kind === "duplicate_key_race") return { kind: "unavailable" };
    if (claimResult.kind === "rejected_result_replay") {
      return { kind: "rejected", reason: claimResult.rejectionCode, replayed: true };
    }
    if (claimResult.kind === "completed_result_replay") {
      try {
        const order = await dependencies.findOrder(claimResult.resultReference, input.userId);
        return order ? { kind: "replayed", order } : { kind: "unavailable" };
      } catch {
        return { kind: "unavailable" };
      }
    }
    if (claimResult.kind !== "claimed") return { kind: "unavailable" };

    const claim = claimResult.claim;
    const stopHeartbeat = dependencies.startClaimHeartbeat?.(claim);
    try {
      return await dependencies.withTransaction(async (session) => {
        const storedClaim = await dependencies.findIdempotencyByIdentity(input.userId as string, input.idempotencyKey as string, session);
        if (
          !storedClaim || storedClaim.status !== "in_progress" || storedClaim.userId !== input.userId ||
          storedClaim.recordId.toLowerCase() !== claim.recordId.toLowerCase() ||
          storedClaim.requestFingerprint !== claim.requestFingerprint ||
          storedClaim.attemptToken !== claim.attemptToken
        ) throw new LimitOrderAbort({ kind: "unavailable" });
        if (await dependencies.findOrderForIdempotency(input.userId as string, claim.recordId, session)) {
          throw new LimitOrderAbort({ kind: "unavailable" });
        }
        if (expiryAlreadyPast || (request.expiresAt !== undefined && request.expiresAt.getTime() <= dependencies.now().getTime())) {
          const finalized = await dependencies.markRejected(claim, "expiry_not_future", session);
          if (finalized.kind !== "finalized") throw new LimitOrderAbort({ kind: "unavailable" });
          return { kind: "rejected", reason: "expiry_not_future" };
        }

        await expirePendingOrdersInTransaction(input.userId as string, session);

        const notional = request.orderType === "LIMIT"
          ? calculateLimitOrderNotionalPaise(request.quantity, request.limitPricePaise)
          : null;
        if (request.orderType === "LIMIT" && notional === null) {
          throw new LimitOrderAbort({ kind: "invalid_request" });
        }
        const reservation = request.orderType === "LIMIT" && request.side === "BUY"
          ? await dependencies.reserveCash(input.userId as string, notional!, session)
          : await dependencies.reserveShares({
              userId: input.userId as string,
              exchange: request.exchange,
              symbol: request.symbol,
              quantity: request.quantity,
            }, session);
        if (reservation.kind !== "updated") {
          const reason = reservation.kind === "insufficient_or_missing_portfolio"
            ? "insufficient_virtual_cash"
            : reservation.kind === "insufficient_quantity" || reservation.kind === "position_not_found"
              ? "insufficient_position_quantity"
              : null;
          if (!reason) throw new LimitOrderAbort({ kind: "unavailable" });
          const finalized = await dependencies.markRejected(claim, reason, session);
          if (finalized.kind !== "finalized") throw new LimitOrderAbort({ kind: "unavailable" });
          return { kind: "rejected", reason };
        }

        const order = await dependencies.createOrder({
          userId: input.userId as string,
          exchange: request.exchange,
          symbol: request.symbol,
          side: request.side,
          orderType: request.orderType,
          quantity: request.quantity,
          filledQuantity: 0,
          ...(request.orderType === "LIMIT"
            ? { limitPricePaise: request.limitPricePaise }
            : { stopPricePaise: request.stopPricePaise }),
          status: "PENDING",
          idempotencyRecordId: claim.recordId,
          ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
        }, session);
        if (request.expiresAt) {
          await dependencies.enqueueOrderExpiryInTransaction?.(order._id.toString(), request.expiresAt, session);
        }
        await persistOrderNotification(order, "ORDER_PLACED", order.createdAt, session);
        const finalized = await dependencies.markCompleted(claim, order._id.toString(), session);
        if (finalized.kind !== "finalized") throw new LimitOrderAbort({ kind: "unavailable" });
        return { kind: "created", order };
      });
    } catch (error) {
      const result = transactionFailure(error);
      if (error instanceof MongoTransactionError) {
        if (result.kind === "transaction_unsupported" || result.kind === "transaction_unavailable" || result.kind === "transaction_aborted") {
          await dependencies.makeClaimRetryable?.(claim);
        } else if (result.kind === "transaction_commit_unknown" || result.kind === "transaction_commit_failed") {
          await dependencies.markClaimUncertain?.(claim);
        }
      }
      return result;
    } finally {
      stopHeartbeat?.();
    }
  }

  const create = (input: { userId: unknown; idempotencyKey: unknown; request: unknown }) =>
    createForOrderType(input, "LIMIT");
  const createStopLoss = (input: { userId: unknown; idempotencyKey: unknown; request: unknown }) =>
    createForOrderType(input, "STOP_LOSS");

  async function loadBracket(
    userId: string,
    entryOrder: OrderDocument,
    session?: ClientSession,
  ): Promise<BracketOrderGroup | null> {
    const bracketId = entryOrder.bracketId;
    const takeProfitId = entryOrder.bracketTakeProfitOrderId;
    const stopLossId = entryOrder.bracketStopLossOrderId;
    if (entryOrder.bracketRole !== "ENTRY" || !bracketId || !takeProfitId || !stopLossId) return null;
    const [takeProfitOrder, stopLossOrder] = await Promise.all([
      dependencies.findOrder(takeProfitId.toString(), userId, session),
      dependencies.findOrder(stopLossId.toString(), userId, session),
    ]);
    if (
      !takeProfitOrder || !stopLossOrder ||
      takeProfitOrder.bracketRole !== "TAKE_PROFIT" || stopLossOrder.bracketRole !== "STOP_LOSS" ||
      takeProfitOrder.bracketId?.toString() !== bracketId.toString() ||
      stopLossOrder.bracketId?.toString() !== bracketId.toString() ||
      takeProfitOrder.bracketParentOrderId?.toString() !== entryOrder._id.toString() ||
      stopLossOrder.bracketParentOrderId?.toString() !== entryOrder._id.toString() ||
      takeProfitOrder.bracketOcoPeerOrderId?.toString() !== stopLossOrder._id.toString() ||
      stopLossOrder.bracketOcoPeerOrderId?.toString() !== takeProfitOrder._id.toString() ||
      takeProfitOrder.userId !== userId || stopLossOrder.userId !== userId ||
      entryOrder.orderType !== "LIMIT" || entryOrder.side !== "BUY" ||
      takeProfitOrder.orderType !== "LIMIT" || stopLossOrder.orderType !== "STOP_LOSS" ||
      takeProfitOrder.exchange !== entryOrder.exchange || stopLossOrder.exchange !== entryOrder.exchange ||
      takeProfitOrder.symbol !== entryOrder.symbol || stopLossOrder.symbol !== entryOrder.symbol ||
      takeProfitOrder.quantity !== entryOrder.quantity || stopLossOrder.quantity !== entryOrder.quantity ||
      takeProfitOrder.side !== "SELL" || stopLossOrder.side !== "SELL" ||
      typeof entryOrder.limitPricePaise !== "number" || typeof takeProfitOrder.limitPricePaise !== "number" ||
      typeof stopLossOrder.stopPricePaise !== "number" ||
      takeProfitOrder.limitPricePaise <= entryOrder.limitPricePaise ||
      stopLossOrder.stopPricePaise >= entryOrder.limitPricePaise ||
      takeProfitOrder.bracketActive !== false || stopLossOrder.bracketActive !== false ||
      entryOrder.filledQuantity !== 0 || takeProfitOrder.filledQuantity !== 0 || stopLossOrder.filledQuantity !== 0 ||
      entryOrder.status !== takeProfitOrder.status || entryOrder.status !== stopLossOrder.status
    ) return null;
    return { bracketId: bracketId.toString(), entryOrder, takeProfitOrder, stopLossOrder };
  }

  async function createBracket(input: { userId: unknown; idempotencyKey: unknown; request: unknown }): Promise<LimitOrderOperationResult> {
    if (!isValidUserId(input.userId)) return { kind: "invalid_user" };
    if (!isValidIdempotencyKey(input.idempotencyKey)) return { kind: "invalid_key" };
    const now = dependencies.now();
    let validation = validateBracketOrderRequest(input.request, now);
    let expiryAlreadyPast = false;
    if (!validation.success) {
      if (validation.error !== "expiry_not_future") return { kind: "invalid_request" };
      validation = validateBracketOrderRequest(input.request, new Date(0));
      if (!validation.success) return { kind: "invalid_request" };
      expiryAlreadyPast = true;
    }
    const request = validation.request;
    try {
      await Promise.all([prepare(), dependencies.initializePortfolio(input.userId)]);
    } catch {
      return { kind: "unavailable" };
    }

    let claimResult: IdempotencyClaimResult;
    try {
      claimResult = await dependencies.claimIdempotency(input.userId, input.idempotencyKey, request);
    } catch {
      return { kind: "unavailable" };
    }
    if (claimResult.kind === "in_progress") return { kind: "in_progress" };
    if (claimResult.kind === "idempotency_conflict") return { kind: "idempotency_conflict" };
    if (claimResult.kind === "invalid_idempotency_key") return { kind: "invalid_key" };
    if (claimResult.kind === "invalid_authenticated_user") return { kind: "invalid_user" };
    if (claimResult.kind === "invalid_market_order_request") return { kind: "invalid_request" };
    if (claimResult.kind === "persistence_failure" || claimResult.kind === "duplicate_key_race") return { kind: "unavailable" };
    if (claimResult.kind === "rejected_result_replay") {
      return { kind: "rejected", reason: claimResult.rejectionCode, replayed: true };
    }
    if (claimResult.kind === "completed_result_replay") {
      try {
        const entryOrder = await dependencies.findOrder(claimResult.resultReference, input.userId);
        if (!entryOrder) return { kind: "unavailable" };
        const bracket = await loadBracket(input.userId, entryOrder);
        return bracket ? { kind: "bracket_replayed", bracket } : { kind: "unavailable" };
      } catch {
        return { kind: "unavailable" };
      }
    }
    if (claimResult.kind !== "claimed") return { kind: "unavailable" };

    const claim = claimResult.claim;
    const stopHeartbeat = dependencies.startClaimHeartbeat?.(claim);
    try {
      return await dependencies.withTransaction(async (session) => {
        const storedClaim = await dependencies.findIdempotencyByIdentity(input.userId as string, input.idempotencyKey as string, session);
        if (
          !storedClaim || storedClaim.status !== "in_progress" || storedClaim.userId !== input.userId ||
          storedClaim.recordId.toLowerCase() !== claim.recordId.toLowerCase() ||
          storedClaim.requestFingerprint !== claim.requestFingerprint ||
          storedClaim.attemptToken !== claim.attemptToken
        ) throw new LimitOrderAbort({ kind: "unavailable" });
        if (await dependencies.findOrderForIdempotency(input.userId as string, claim.recordId, session)) {
          throw new LimitOrderAbort({ kind: "unavailable" });
        }
        if (expiryAlreadyPast || (request.expiresAt !== undefined && request.expiresAt.getTime() <= dependencies.now().getTime())) {
          const finalized = await dependencies.markRejected(claim, "expiry_not_future", session);
          if (finalized.kind !== "finalized") throw new LimitOrderAbort({ kind: "unavailable" });
          return { kind: "rejected", reason: "expiry_not_future" };
        }
        await expirePendingOrdersInTransaction(input.userId as string, session);
        const reservationAmount = calculateLimitOrderNotionalPaise(request.quantity, request.entryLimitPricePaise);
        if (reservationAmount === null) throw new LimitOrderAbort({ kind: "invalid_request" });
        const reservation = await dependencies.reserveCash(input.userId as string, reservationAmount, session);
        if (reservation.kind !== "updated") {
          const reason = reservation.kind === "insufficient_or_missing_portfolio" ? "insufficient_virtual_cash" : null;
          if (!reason) throw new LimitOrderAbort({ kind: "unavailable" });
          const finalized = await dependencies.markRejected(claim, reason, session);
          if (finalized.kind !== "finalized") throw new LimitOrderAbort({ kind: "unavailable" });
          return { kind: "rejected", reason };
        }

        const bracketId = new Types.ObjectId();
        const entryId = new Types.ObjectId();
        const takeProfitId = new Types.ObjectId();
        const stopLossId = new Types.ObjectId();
        const commonFields = {
          userId: input.userId as string,
          exchange: request.exchange,
          symbol: request.symbol,
          quantity: request.quantity,
          filledQuantity: 0 as const,
          status: "PENDING" as const,
          bracketId,
        };
        const entryOrder = await dependencies.createOrder({
          ...commonFields,
          _id: entryId,
          side: "BUY",
          orderType: "LIMIT",
          limitPricePaise: request.entryLimitPricePaise,
          idempotencyRecordId: claim.recordId,
          bracketRole: "ENTRY",
          bracketTakeProfitOrderId: takeProfitId,
          bracketStopLossOrderId: stopLossId,
          ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
        }, session);
        if (request.expiresAt) {
          await dependencies.enqueueOrderExpiryInTransaction?.(entryOrder._id.toString(), request.expiresAt, session);
        }
        const takeProfitOrder = await dependencies.createOrder({
          ...commonFields,
          _id: takeProfitId,
          side: "SELL",
          orderType: "LIMIT",
          limitPricePaise: request.takeProfitPricePaise,
          bracketRole: "TAKE_PROFIT",
          bracketParentOrderId: entryId,
          bracketOcoPeerOrderId: stopLossId,
          bracketActive: false,
        }, session);
        const stopLossOrder = await dependencies.createOrder({
          ...commonFields,
          _id: stopLossId,
          side: "SELL",
          orderType: "STOP_LOSS",
          stopPricePaise: request.stopPricePaise,
          bracketRole: "STOP_LOSS",
          bracketParentOrderId: entryId,
          bracketOcoPeerOrderId: takeProfitId,
          bracketActive: false,
        }, session);
        const finalized = await dependencies.markCompleted(claim, entryOrder._id.toString(), session);
        if (finalized.kind !== "finalized") throw new LimitOrderAbort({ kind: "unavailable" });
        const bracket = await loadBracket(input.userId as string, entryOrder, session);
        if (!bracket || bracket.takeProfitOrder._id.toString() !== takeProfitOrder._id.toString() ||
          bracket.stopLossOrder._id.toString() !== stopLossOrder._id.toString()) {
          throw new LimitOrderAbort({ kind: "unavailable" });
        }
        await persistOrderNotification(entryOrder, "ORDER_PLACED", entryOrder.createdAt, session, "BRACKET");
        return { kind: "bracket_created", bracket };
      });
    } catch (error) {
      const result = transactionFailure(error);
      if (error instanceof MongoTransactionError) {
        if (result.kind === "transaction_unsupported" || result.kind === "transaction_unavailable" || result.kind === "transaction_aborted") {
          await dependencies.makeClaimRetryable?.(claim);
        } else if (result.kind === "transaction_commit_unknown" || result.kind === "transaction_commit_failed") {
          await dependencies.markClaimUncertain?.(claim);
        }
      }
      return result;
    } finally {
      stopHeartbeat?.();
    }
  }

  async function list(userId: unknown): Promise<{ kind: "listed"; orders: OrderDocument[] } | LimitOrderOperationResult> {
    if (!isValidUserId(userId)) return { kind: "invalid_user" };
    try {
      await prepare();
      await processExpired(userId);
      return { kind: "listed", orders: await dependencies.listOrders(userId) };
    } catch (error) {
      return transactionFailure(error);
    }
  }

  async function get(userId: unknown, orderId: unknown): Promise<{ kind: "found"; order: OrderDocument } | LimitOrderOperationResult> {
    if (!isValidUserId(userId)) return { kind: "invalid_user" };
    if (!isValidObjectId(orderId)) return { kind: "invalid_request" };
    try {
      await prepare();
      await processExpired(userId, { orderId });
      const order = await dependencies.findOrder(orderId, userId);
      return order ? { kind: "found", order } : { kind: "not_found" };
    } catch (error) {
      return transactionFailure(error);
    }
  }

  async function getBracket(
    userId: unknown,
    bracketId: unknown,
  ): Promise<{ kind: "bracket_found"; bracket: BracketOrderGroup } | LimitOrderOperationResult> {
    if (!isValidUserId(userId)) return { kind: "invalid_user" };
    if (!isValidObjectId(bracketId)) return { kind: "invalid_request" };
    try {
      await prepare();
      await processExpired(userId);
      const orders = await dependencies.listOrders(userId);
      const entryOrder = orders.find((order) =>
        order.bracketRole === "ENTRY" && order.bracketId?.toString() === bracketId,
      );
      if (!entryOrder) return { kind: "not_found" };
      const bracket = await loadBracket(userId, entryOrder);
      return bracket ? { kind: "bracket_found", bracket } : { kind: "unavailable" };
    } catch (error) {
      return transactionFailure(error);
    }
  }

  async function cancel(userId: unknown, orderId: unknown): Promise<LimitOrderOperationResult> {
    if (!isValidUserId(userId)) return { kind: "invalid_user" };
    if (!isValidObjectId(orderId)) return { kind: "invalid_request" };
    try {
      await prepare();
      const now = dependencies.now();
      return await dependencies.withTransaction(async (session) => {
        const order = await dependencies.findOrder(orderId, userId, session);
        if (!order) return { kind: "not_found" };
        if (order.bracketRole === "TAKE_PROFIT" || order.bracketRole === "STOP_LOSS") return { kind: "not_cancellable" };
        if (order.orderType === "STOP_LOSS" && order.filledQuantity === 0) {
          if (order.status === "CANCELLED") return { kind: "cancelled", order };
          if (order.status === "EXPIRED") return { kind: "expired" };
        }
        if (order.bracketRole === "ENTRY") {
          if (order.status === "CANCELLED") return { kind: "cancelled", order };
          if (order.status === "EXPIRED") return { kind: "expired" };
        }
        const targetStatus = order.expiresAt && order.expiresAt.getTime() <= now.getTime() ? "EXPIRED" : "CANCELLED";
        const transition = validatePendingOrderTransition(order, targetStatus, now);
        if (!transition.success) return { kind: "not_cancellable" };
        const transitioned = await dependencies.transitionPending(orderId, userId, targetStatus, now, session);
        if (!transitioned) return { kind: "not_cancellable" };
        if (order.bracketRole === "ENTRY") {
          if (
            !order.bracketId || !order.bracketTakeProfitOrderId || !order.bracketStopLossOrderId ||
            !await dependencies.transitionInactiveBracketChildren({
              userId,
              bracketId: order.bracketId,
              parentOrderId: order._id.toString(),
              takeProfitOrderId: order.bracketTakeProfitOrderId,
              stopLossOrderId: order.bracketStopLossOrderId,
              status: targetStatus,
              at: now,
            }, session)
          ) throw new Error("Inactive bracket children could not be terminated atomically.");
        }
        await releaseReservation(order, session);
        await persistOrderNotification(
          order,
          targetStatus === "EXPIRED" ? "ORDER_EXPIRED" : "ORDER_CANCELLED",
          now,
          session,
          order.bracketRole === "ENTRY" ? "BRACKET" : order.orderType,
        );
        if (targetStatus === "EXPIRED") return { kind: "expired" };
        const updatedOrder = await dependencies.findOrder(orderId, userId, session);
        return updatedOrder ? { kind: "cancelled", order: updatedOrder } : { kind: "unavailable" };
      });
    } catch (error) {
      return transactionFailure(error);
    }
  }

  return Object.freeze({
    create,
    createStopLoss,
    createBracket,
    list,
    get,
    getBracket,
    cancel,
    refreshExpiredOrders,
    processExpiryJob,
    expirePendingOrdersInTransaction: async (userId: string, session: ClientSession) => {
      if (!isValidUserId(userId)) throw new Error("An authenticated owner is required to expire orders.");
      await expirePendingOrdersInTransaction(userId, session);
    },
  });
}

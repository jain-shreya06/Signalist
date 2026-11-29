import type { Request, RequestHandler, Response } from "express";
import { validateLimitOrderRequest } from "../domain/limit-order-request.js";
import { validateStopLossOrderRequest } from "../domain/stop-loss-order-request.js";
import { validateBracketOrderRequest } from "../domain/bracket-order-request.js";
import { IDEMPOTENCY_KEY_HEADER, isValidIdempotencyKey } from "../domain/order-idempotency.js";
import type { OrderDocument } from "../models/order.model.js";
import type { LimitOrderOperationResult, LimitOrderService } from "../services/limit-order.service.js";

type VerifiedSession = Readonly<{ user: Readonly<{ id: string }> }> | null;

export type ConditionalOrderMonitoringStatus =
  | "not_applicable"
  | "worker_disabled"
  | "provider_unavailable"
  | "provider_disconnected"
  | "not_currently_subscribed"
  | "waiting_for_fresh_quote"
  | "fresh_data_available"
  | "status_unavailable";

type LimitOrderRouteDependencies = Readonly<{
  getSession: (request: Request) => Promise<VerifiedSession>;
  limitOrderService: LimitOrderService;
  getConditionalOrderMonitoringStatus?: (
    instrument: Readonly<{ exchange: string; symbol: string }>,
  ) => Promise<ConditionalOrderMonitoringStatus>;
}>;

export type LimitOrderRouteHandlers = Readonly<{
  authenticate: RequestHandler;
  create: RequestHandler;
  createStopLoss: RequestHandler;
  createBracket: RequestHandler;
  list: RequestHandler;
  get: RequestHandler;
  getBracket: RequestHandler;
  cancel: RequestHandler;
}>;

function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 255;
}

function publicOrder(
  order: OrderDocument,
  conditionalMonitoringStatus: ConditionalOrderMonitoringStatus = "not_applicable",
) {
  return {
    id: order._id.toString(),
    exchange: order.exchange,
    symbol: order.symbol,
    side: order.side,
    orderType: order.orderType,
    quantity: order.quantity,
    filledQuantity: order.filledQuantity,
    limitPricePaise: order.limitPricePaise ?? null,
    stopPricePaise: order.stopPricePaise ?? null,
    bracketId: order.bracketId?.toString() ?? null,
    bracketRole: order.bracketRole ?? null,
    bracketTakeProfitOrderId: order.bracketTakeProfitOrderId?.toString() ?? null,
    bracketStopLossOrderId: order.bracketStopLossOrderId?.toString() ?? null,
    bracketParentOrderId: order.bracketParentOrderId?.toString() ?? null,
    bracketOcoPeerOrderId: order.bracketOcoPeerOrderId?.toString() ?? null,
    bracketActive: order.bracketActive ?? null,
    status: order.status,
    expiresAt: order.expiresAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    expiredAt: order.expiredAt?.toISOString() ?? null,
    reconciliationRequiredAt: order.reconciliationRequiredAt?.toISOString() ?? null,
    conditionalMonitoringStatus,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

function sendUnavailable(response: Response, result: LimitOrderOperationResult): void {
  switch (result.kind) {
    case "invalid_user":
      response.status(401).json({ error: "unauthorized" });
      return;
    case "invalid_key":
      response.status(400).json({ error: "invalid_idempotency_key" });
      return;
    case "invalid_request":
      response.status(400).json({ error: "invalid_order_request" });
      return;
    case "idempotency_conflict":
      response.status(409).json({ error: "idempotency_conflict" });
      return;
    case "in_progress":
      response.status(202).json({ status: "in_progress", error: "request_in_progress" });
      return;
    case "rejected":
      response.status(result.reason === "expiry_not_future" ? 400 :
        result.reason === "insufficient_virtual_cash" || result.reason === "insufficient_position_quantity" ? 422 : 409)
        .json({ status: "rejected", replayed: result.replayed === true, error: result.reason });
      return;
    case "not_found":
      response.status(404).json({ error: "order_not_found" });
      return;
    case "not_cancellable":
      response.status(409).json({ error: "order_not_cancellable" });
      return;
    case "expired":
      response.status(200).json({ status: "EXPIRED" });
      return;
    case "transaction_commit_unknown":
    case "transaction_commit_failed":
      response.status(503).json({ status: "unknown", error: "order_outcome_unknown" });
      return;
    case "transaction_unsupported":
    case "transaction_unavailable":
    case "transaction_aborted":
    case "unavailable":
      response.status(503).json({ error: "order_service_unavailable" });
      return;
    case "created":
    case "replayed":
    case "cancelled":
    case "bracket_created":
    case "bracket_replayed":
      response.status(503).json({ error: "order_service_unavailable" });
      return;
  }
}

export function createLimitOrderRouteHandlers(
  dependencies: LimitOrderRouteDependencies,
): LimitOrderRouteHandlers {
  const authenticate: RequestHandler = async (request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const session = await dependencies.getSession(request);
      if (!session || !isValidUserId(session.user?.id)) {
        response.status(401).json({ error: "unauthorized" });
        return;
      }
      response.locals.authenticatedUserId = session.user.id;
      next();
    } catch {
      response.status(503).json({ error: "authentication_unavailable" });
    }
  };

  const create: RequestHandler = async (request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const validation = validateLimitOrderRequest(request.body, new Date(0));
    if (!validation.success) {
      response.status(400).json({ error: "invalid_order_request", field: validation.field });
      return;
    }
    const idempotencyKey = request.get(IDEMPOTENCY_KEY_HEADER);
    if (idempotencyKey === undefined || !isValidIdempotencyKey(idempotencyKey)) {
      response.status(400).json({ error: idempotencyKey === undefined ? "missing_idempotency_key" : "invalid_idempotency_key" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.create({
        userId,
        idempotencyKey,
        request: validation.request,
      });
      if (result.kind === "created" || result.kind === "replayed") {
        response.status(result.kind === "created" ? 201 : 200).json({
          status: result.order.status,
          replayed: result.kind === "replayed",
          order: publicOrder(result.order),
        });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  const createStopLoss: RequestHandler = async (request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const validation = validateStopLossOrderRequest(request.body, new Date(0));
    if (!validation.success) {
      if (validation.error === "unsupported_side") {
        response.status(422).json({
          error: "unsupported_stop_loss_side",
          message: "BUY stop-loss orders are not supported because the stop price is a trigger threshold, not a maximum execution price, so maximum financial exposure cannot be safely bounded.",
        });
        return;
      }
      response.status(400).json({ error: "invalid_order_request", field: validation.field });
      return;
    }
    const idempotencyKey = request.get(IDEMPOTENCY_KEY_HEADER);
    if (idempotencyKey === undefined || !isValidIdempotencyKey(idempotencyKey)) {
      response.status(400).json({ error: idempotencyKey === undefined ? "missing_idempotency_key" : "invalid_idempotency_key" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.createStopLoss({
        userId,
        idempotencyKey,
        request: validation.request,
      });
      if (result.kind === "created" || result.kind === "replayed") {
        response.status(result.kind === "created" ? 201 : 200).json({
          status: result.order.status,
          replayed: result.kind === "replayed",
          message: "The stop price is a trigger threshold, not a guaranteed execution price. Automatic trigger evaluation and execution are not active.",
          order: publicOrder(result.order),
        });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  const createBracket: RequestHandler = async (request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const validation = validateBracketOrderRequest(request.body, new Date(0));
    if (!validation.success) {
      if (validation.error === "unsupported_side") {
        response.status(422).json({
          error: "unsupported_bracket_entry_side",
          message: "SELL-entry brackets are unsupported because safe short-position and BUY-exit reservations are not implemented.",
        });
        return;
      }
      response.status(400).json({ error: "invalid_bracket_request", field: validation.field });
      return;
    }
    const idempotencyKey = request.get(IDEMPOTENCY_KEY_HEADER);
    if (idempotencyKey === undefined || !isValidIdempotencyKey(idempotencyKey)) {
      response.status(400).json({ error: idempotencyKey === undefined ? "missing_idempotency_key" : "invalid_idempotency_key" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.createBracket({
        userId,
        idempotencyKey,
        request: validation.request,
      });
      if (result.kind === "bracket_created" || result.kind === "bracket_replayed") {
        response.status(result.kind === "bracket_created" ? 201 : 200).json({
          status: result.bracket.entryOrder.status,
          replayed: result.kind === "bracket_replayed",
          bracket: {
            id: result.bracket.bracketId,
            entryOrder: publicOrder(result.bracket.entryOrder),
            takeProfitOrder: publicOrder(result.bracket.takeProfitOrder),
            stopLossOrder: publicOrder(result.bracket.stopLossOrder),
          },
          message: "Exit orders are linked but inactive until an actual parent fill. Limit execution, child activation, automatic trigger evaluation, and OCO execution are not active.",
        });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  const list: RequestHandler = async (_request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.list(userId);
      if (result.kind === "listed") {
        const orders = await Promise.all(result.orders.map(async (order) => {
          if (
            order.status !== "PENDING" ||
            (order.orderType !== "LIMIT" && order.orderType !== "STOP_LOSS") ||
            order.bracketRole !== undefined
          ) return publicOrder(order);
          let monitoringStatus: ConditionalOrderMonitoringStatus = "status_unavailable";
          try {
            monitoringStatus = await dependencies.getConditionalOrderMonitoringStatus?.({
              exchange: order.exchange,
              symbol: order.symbol,
            }) ?? "status_unavailable";
          } catch {
            monitoringStatus = "status_unavailable";
          }
          return publicOrder(order, monitoringStatus);
        }));
        response.status(200).json({ orders });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  const get: RequestHandler = async (request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.get(userId, request.params.orderId);
      if (result.kind === "found") {
        response.status(200).json({ order: publicOrder(result.order) });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  const getBracket: RequestHandler = async (request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.getBracket(userId, request.params.bracketId);
      if (result.kind === "bracket_found") {
        response.status(200).json({
          bracket: {
            id: result.bracket.bracketId,
            entryOrder: publicOrder(result.bracket.entryOrder),
            takeProfitOrder: publicOrder(result.bracket.takeProfitOrder),
            stopLossOrder: publicOrder(result.bracket.stopLossOrder),
          },
        });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  const cancel: RequestHandler = async (request, response) => {
    const userId: unknown = response.locals.authenticatedUserId;
    if (!isValidUserId(userId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const result = await dependencies.limitOrderService.cancel(userId, request.params.orderId);
      if (result.kind === "cancelled") {
        response.status(200).json({ status: result.order.status, order: publicOrder(result.order) });
        return;
      }
      sendUnavailable(response, result);
    } catch {
      response.status(503).json({ error: "order_service_unavailable" });
    }
  };

  return Object.freeze({ authenticate, create, createStopLoss, createBracket, list, get, getBracket, cancel });
}
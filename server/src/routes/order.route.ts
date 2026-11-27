import type { Request, RequestHandler } from "express";
import { validateMarketOrderRequest } from "../domain/market-order-request.js";
import { IDEMPOTENCY_KEY_HEADER, isValidIdempotencyKey } from "../domain/order-idempotency.js";
import type { BuyExecutionResult } from "../services/buy-execution.service.js";
import type { SellExecutionResult } from "../services/sell-execution.service.js";

type VerifiedSession = { user: { id: string } } | null;

export type OrderExecutionService = Readonly<{
  execute: (input: {
    authenticatedUserId: unknown;
    idempotencyKey: unknown;
    request: unknown;
  }) => Promise<BuyExecutionResult | SellExecutionResult>;
}>;

export type OrderExecutionInput = Parameters<OrderExecutionService["execute"]>[0];

export type BuyOrderExecutionService = Readonly<{
  execute: (input: OrderExecutionInput) => Promise<BuyExecutionResult>;
}>;

export type SellOrderExecutionService = Readonly<{
  execute: (input: OrderExecutionInput) => Promise<SellExecutionResult>;
}>;

type OrderRouteDependencies = Readonly<{
  getSession: (request: Request) => Promise<VerifiedSession>;
  buyExecutionService: BuyOrderExecutionService;
  sellExecutionService: SellOrderExecutionService;
}>;

export type OrderRouteHandlers = Readonly<{
  authenticate: RequestHandler;
  buy: RequestHandler;
  sell: RequestHandler;
}>;

type RouteSide = "BUY" | "SELL";

function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 255;
}

function mapEligibilityReason(reason: string): { status: number; error: string } {
  switch (reason) {
    case "unsupported_instrument":
      return { status: 422, error: "unsupported_instrument" };
    case "quote_unavailable":
      return { status: 503, error: "quote_unavailable" };
    case "quote_stale":
    case "quote_too_old":
    case "quote_timestamp_invalid":
    case "quote_from_future":
    case "quote_invalid":
    case "instrument_mismatch":
    case "currency_mismatch":
    case "unsupported_data_mode":
      return { status: 422, error: "quote_not_eligible" };
    case "provider_entitlement_unverified":
      return { status: 503, error: "market_data_entitlement_unverified" };
    case "market_closed":
      return { status: 422, error: "market_closed" };
    case "non_trading_day":
      return { status: 422, error: "non_trading_day" };
    case "session_not_eligible":
      return { status: 422, error: "session_not_eligible" };
    case "session_unknown":
      return { status: 503, error: "session_unknown" };
    default:
      return { status: 503, error: "market_data_unavailable" };
  }
}

function mapRejection(result: Extract<BuyExecutionResult | SellExecutionResult, { kind: "rejected" }>) {
  if (result.eligibilityReason) return mapEligibilityReason(result.eligibilityReason);
  switch (result.rejectionCode) {
    case "insufficient_virtual_cash":
      return { status: 422, error: "insufficient_buying_power" };
    case "insufficient_position_quantity":
    case "position_unavailable":
      return { status: 422, error: "insufficient_available_shares" };
    case "portfolio_unavailable":
      return { status: 503, error: "portfolio_unavailable" };
    case "execution_evidence_invalidated":
      return { status: 422, error: "quote_not_eligible" };
    case "invalid_execution_arithmetic":
    case "sale_proceeds_overflow":
      return { status: 422, error: "invalid_execution_value" };
    default:
      return { status: 422, error: "order_rejected" };
  }
}

function successBody(result: Extract<BuyExecutionResult | SellExecutionResult, { kind: "filled" }>) {
  const position = result.position === null
    ? null
    : {
        quantity: result.position.quantity,
        costBasisPaise: result.position.costBasisPaise,
      };
  return {
    status: "completed",
    replayed: false,
    order: {
      id: result.orderId,
      status: result.status,
      exchange: result.exchange,
      symbol: result.symbol,
      side: result.side,
      orderType: "MARKET",
      quantity: result.quantity,
    },
    execution: {
      tradeId: result.tradeId,
      pricePaise: result.executionPricePaise,
      grossValuePaise: result.grossValuePaise,
      currency: result.currency,
      executedAt: result.executedAt.toISOString(),
    },
    portfolio: { availableCashPaise: result.availableCashPaise },
    position,
  };
}

function sendExecutionResult(
  response: Parameters<RequestHandler>[1],
  result: BuyExecutionResult | SellExecutionResult,
): void {
  switch (result.kind) {
    case "filled":
      response.status(201).json(successBody(result));
      return;
    case "replayed":
      response.status(200).json({
        status: "completed",
        replayed: true,
        resultReference: result.resultReference,
        orderStatus: result.status,
      });
      return;
    case "rejected": {
      const mapped = mapRejection(result);
      response.status(mapped.status).json({
        status: "rejected",
        replayed: result.replayed,
        error: mapped.error,
      });
      return;
    }
    case "in_progress":
      response.status(202).json({ status: "in_progress", error: "request_in_progress" });
      return;
    case "idempotency_conflict":
      response.status(409).json({ status: "conflict", error: "idempotency_conflict" });
      return;
    case "invalid_authenticated_user":
      response.status(401).json({ error: "unauthorized" });
      return;
    case "invalid_idempotency_key":
      response.status(400).json({ status: "rejected", error: "invalid_idempotency_key" });
      return;
    case "invalid_request":
      response.status(400).json({ status: "rejected", error: "invalid_order_request" });
      return;
    case "unsupported_side":
      response.status(400).json({ status: "rejected", error: "wrong_order_side" });
      return;
    case "transaction_commit_unknown":
    case "transaction_commit_failed":
      response.status(503).json({ status: "unknown", error: "execution_outcome_unknown" });
      return;
    case "transaction_unsupported":
    case "transaction_unavailable":
      response.status(503).json({ status: "unavailable", error: result.kind });
      return;
    case "transaction_aborted":
      response.status(503).json({ status: "rejected", error: "transaction_aborted" });
      return;
    case "position_update_failed":
      response.status(503).json({ status: "unavailable", error: "position_update_failed" });
      return;
    case "persistence_failure":
      response.status(503).json({ status: "unavailable", error: "persistence_failure" });
      return;
  }
}

export function createOrderRouteHandlers(dependencies: OrderRouteDependencies): OrderRouteHandlers {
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

  function createExecutionHandler(side: RouteSide): RequestHandler {
    return async (request, response) => {
      const authenticatedUserId: unknown = response.locals.authenticatedUserId;
      if (!isValidUserId(authenticatedUserId)) {
        response.status(401).json({ error: "unauthorized" });
        return;
      }

      const validation = validateMarketOrderRequest(request.body);
      if (!validation.success) {
        response.status(400).json({
          status: "rejected",
          error: validation.error === "unexpected_field" ? "unexpected_request_field" : "invalid_order_request",
        });
        return;
      }
      if (validation.request.side !== side) {
        response.status(400).json({ status: "rejected", error: "wrong_order_side" });
        return;
      }

      const idempotencyKey = request.get(IDEMPOTENCY_KEY_HEADER);
      if (idempotencyKey === undefined) {
        response.status(400).json({ status: "rejected", error: "missing_idempotency_key" });
        return;
      }
      if (!isValidIdempotencyKey(idempotencyKey)) {
        response.status(400).json({ status: "rejected", error: "invalid_idempotency_key" });
        return;
      }

      try {
        const service = side === "BUY" ? dependencies.buyExecutionService : dependencies.sellExecutionService;
        const result = await service.execute({
          authenticatedUserId,
          idempotencyKey,
          request: validation.request,
        });
        if (result.kind === "filled" && result.side !== side) {
          response.status(503).json({ status: "unavailable", error: "execution_service_mismatch" });
          return;
        }
        sendExecutionResult(response, result);
      } catch {
        response.status(500).json({ status: "unavailable", error: "internal_error" });
      }
    };
  }

  return Object.freeze({
    authenticate,
    buy: createExecutionHandler("BUY"),
    sell: createExecutionHandler("SELL"),
  });
}

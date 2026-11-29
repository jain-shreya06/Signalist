import type { Request, RequestHandler, Response } from "express";
import type { OrderDocument } from "../models/order.model.js";
import type { TradeDocument } from "../models/trade.model.js";
import type { HistoryOperationResult, HistoryService } from "../services/history.service.js";

type VerifiedSession = Readonly<{ user: Readonly<{ id: string }> }> | null;

export type HistoryRouteHandlers = Readonly<{
  authenticate: RequestHandler;
  listOrders: RequestHandler;
  getOrder: RequestHandler;
  listTrades: RequestHandler;
  getTrade: RequestHandler;
}>;

function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 255;
}

function publicOrder(order: OrderDocument) {
  return {
    id: order._id.toString(),
    exchange: order.exchange,
    symbol: order.symbol,
    side: order.side,
    orderType: order.orderType,
    quantity: order.quantity,
    filledQuantity: order.filledQuantity,
    remainingQuantity: order.quantity - order.filledQuantity,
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
    completedAt: order.completedAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    expiredAt: order.expiredAt?.toISOString() ?? null,
    reconciliationRequiredAt: order.reconciliationRequiredAt?.toISOString() ?? null,
    rejectedAt: order.rejectedAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

function publicTrade(trade: TradeDocument) {
  return {
    id: trade._id.toString(),
    orderId: trade.orderId.toString(),
    fillSequence: trade.fillSequence,
    exchange: trade.exchange,
    symbol: trade.symbol,
    side: trade.side,
    quantity: trade.quantity,
    executionPricePaise: trade.executionPricePaise,
    grossValuePaise: trade.grossValuePaise,
    currency: trade.currency,
    executedAt: trade.executedAt.toISOString(),
  };
}

function sendResult<T extends OrderDocument | TradeDocument>(
  response: Response,
  result: HistoryOperationResult<T>,
  serialize: (item: T) => unknown,
): void {
  switch (result.kind) {
    case "listed":
      response.status(200).json({
        items: result.items.map(serialize),
        pagination: {
          page: result.page,
          pageSize: result.pageSize,
          totalItems: result.totalItems,
          totalPages: result.totalPages,
        },
      });
      return;
    case "found":
      response.status(200).json({ item: serialize(result.item) });
      return;
    case "not_found":
      response.status(404).json({ error: "history_record_not_found" });
      return;
    case "invalid_user":
      response.status(401).json({ error: "unauthorized" });
      return;
    case "invalid_id":
      response.status(400).json({ error: "invalid_history_id" });
      return;
    case "invalid_query":
      response.status(400).json({ error: result.error });
      return;
    case "unavailable":
      response.status(503).json({ error: "history_unavailable" });
      return;
  }
}

export function createHistoryRouteHandlers(dependencies: {
  getSession: (request: Request) => Promise<VerifiedSession>;
  historyService: HistoryService;
}): HistoryRouteHandlers {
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

  function authenticatedUserId(response: Response): string | null {
    const userId: unknown = response.locals.authenticatedUserId;
    return isValidUserId(userId) ? userId : null;
  }

  const listOrders: RequestHandler = async (request, response) => {
    const userId = authenticatedUserId(response);
    if (userId === null) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    sendResult(response, await dependencies.historyService.listOrders(userId, request.query), publicOrder);
  };

  const getOrder: RequestHandler = async (request, response) => {
    const userId = authenticatedUserId(response);
    if (userId === null) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    sendResult(response, await dependencies.historyService.getOrder(userId, request.params.orderId), publicOrder);
  };

  const listTrades: RequestHandler = async (request, response) => {
    const userId = authenticatedUserId(response);
    if (userId === null) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    sendResult(response, await dependencies.historyService.listTrades(userId, request.query), publicTrade);
  };

  const getTrade: RequestHandler = async (request, response) => {
    const userId = authenticatedUserId(response);
    if (userId === null) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    sendResult(response, await dependencies.historyService.getTrade(userId, request.params.tradeId), publicTrade);
  };

  return Object.freeze({ authenticate, listOrders, getOrder, listTrades, getTrade });
}
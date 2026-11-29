import type { Request, RequestHandler } from "express";
import { EXCHANGES } from "../domain/trading.types.js";
import { isNonNegativeSafeInteger, isPositiveSafeInteger, isStockSymbol, normalizeTradingIdentifier } from "../domain/trading-validation.js";
import type { PortfolioDocument } from "../models/portfolio.model.js";

type VerifiedSession = { user: { id: string } } | null;

type PortfolioRouteDependencies = {
  isDatabaseConnected: () => boolean;
  getSession: (request: Request) => Promise<VerifiedSession>;
  initializePortfolio: (userId: string) => Promise<PortfolioDocument>;
};

type PositionRecord = Readonly<{
  userId?: unknown;
  exchange: unknown;
  symbol: unknown;
  quantity: unknown;
  reservedQuantity?: unknown;
  costBasisPaise: unknown;
}>;

type PositionsRouteDependencies = Readonly<{
  isDatabaseConnected: () => boolean;
  getSession: (request: Request) => Promise<VerifiedSession>;
  listPositions: (userId: string) => Promise<readonly PositionRecord[]>;
}>;

export function createGetPortfolioHandler(
  dependencies: PortfolioRouteDependencies,
): RequestHandler {
  return async (request, response) => {
    response.setHeader("Cache-Control", "no-store");

    if (!dependencies.isDatabaseConnected()) {
      response.status(503).json({ error: "portfolio_unavailable" });
      return;
    }

    try {
      const session = await dependencies.getSession(request);
      const userId = session?.user?.id;
      if (typeof userId !== "string" || userId.length === 0) {
        response.status(401).json({ error: "unauthorized" });
        return;
      }

      const portfolio = await dependencies.initializePortfolio(userId);
      response.status(200).json({
        availableCashPaise: portfolio.availableCashPaise,
        reservedCashPaise: portfolio.reservedCashPaise,
        lastResetAt: portfolio.lastResetAt,
        createdAt: portfolio.createdAt,
        updatedAt: portfolio.updatedAt,
      });
    } catch {
      response.status(503).json({ error: "portfolio_unavailable" });
    }
  };
}

export function createGetPortfolioPositionsHandler(
  dependencies: PositionsRouteDependencies,
): RequestHandler {
  return async (request, response) => {
    response.setHeader("Cache-Control", "no-store");

    if (!dependencies.isDatabaseConnected()) {
      response.status(503).json({ error: "positions_unavailable" });
      return;
    }

    try {
      const session = await dependencies.getSession(request);
      const userId = session?.user?.id;
      if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
        response.status(401).json({ error: "unauthorized" });
        return;
      }

      const positions = await dependencies.listPositions(userId);
      const publicPositions = positions.map((position) => {
        const exchange = normalizeTradingIdentifier(position.exchange);
        const symbol = normalizeTradingIdentifier(position.symbol);
        const quantity = position.quantity;
        const reservedQuantity = position.reservedQuantity === undefined ? 0 : position.reservedQuantity;
        const costBasisPaise = position.costBasisPaise;
        if (
          !EXCHANGES.some((value) => value === exchange) || exchange !== position.exchange ||
          !isStockSymbol(symbol) || symbol !== position.symbol ||
          !isPositiveSafeInteger(quantity) ||
          !isNonNegativeSafeInteger(reservedQuantity) || reservedQuantity > quantity ||
          !isNonNegativeSafeInteger(costBasisPaise)
        ) throw new Error("Persisted portfolio position is invalid.");
        return {
          exchange,
          symbol,
          quantity,
          reservedQuantity,
          costBasisPaise,
        };
      });
      response.status(200).json({ positions: publicPositions });
    } catch {
      response.status(503).json({ error: "positions_unavailable" });
    }
  };
}

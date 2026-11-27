import type { Request, RequestHandler } from "express";
import type { PortfolioDocument } from "../models/portfolio.model.js";

type VerifiedSession = { user: { id: string } } | null;

type PortfolioRouteDependencies = {
  isDatabaseConnected: () => boolean;
  getSession: (request: Request) => Promise<VerifiedSession>;
  initializePortfolio: (userId: string) => Promise<PortfolioDocument>;
};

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

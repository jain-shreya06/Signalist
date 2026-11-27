import express, { type Request } from "express";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { getAuth } from "./auth.js";
import { isDatabaseConnected } from "./database.js";
import { mapAuthProfile } from "./profile.js";
import { initializePortfolio } from "./services/portfolio-initialization.service.js";
import { createGetPortfolioHandler } from "./routes/portfolio.route.js";
import { createMarketDataRouteHandlers } from "./routes/market-data.route.js";
import {
  createOrderRouteHandlers,
  type BuyOrderExecutionService,
  type SellOrderExecutionService,
} from "./routes/order.route.js";
import {
  createMarketDataService,
  type MarketDataProvider,
  type MarketDataProviderResult,
} from "./services/market-data.service.js";
import { createMarketOrderEligibilityService } from "./services/market-order-eligibility.service.js";
import { createPersistedBuyExecutionService } from "./services/buy-execution.service.js";
import { createPersistedSellExecutionService } from "./services/sell-execution.service.js";
import type {
  HistoricalCandle,
  InstrumentIdentity,
  NormalizedQuote,
} from "./domain/market-data/market-data.types.js";

const unavailableMarketDataProvider: MarketDataProvider = {
  async fetchQuote(
    _instrument: InstrumentIdentity,
  ): Promise<MarketDataProviderResult<NormalizedQuote>> {
    return { success: false, error: "entitlement_unverified" };
  },
  async fetchCandles(
    _instrument: InstrumentIdentity,
  ): Promise<MarketDataProviderResult<readonly HistoricalCandle[]>> {
    return { success: false, error: "entitlement_unverified" };
  },
};

export function createApp(dependencies: {
  marketDataProvider?: MarketDataProvider;
  getMarketDataSession?: (request: Request) => Promise<{ user: { id: string } } | null>;
  getOrderSession?: (request: Request) => Promise<{ user: { id: string } } | null>;
  buyExecutionService?: BuyOrderExecutionService;
  sellExecutionService?: SellOrderExecutionService;
} = {}) {
const app = express();
app.disable("x-powered-by");

const marketDataService = createMarketDataService(
  dependencies.marketDataProvider ?? unavailableMarketDataProvider,
);
const marketDataHandlers = createMarketDataRouteHandlers({
  getSession: dependencies.getMarketDataSession ?? (async (request) => {
    const auth = await getAuth();
    return auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });
  }),
  marketDataService,
});
const orderEligibilityService = createMarketOrderEligibilityService({
  fetchQuote: (instrument) => marketDataService.fetchQuote(instrument),
});
const orderHandlers = createOrderRouteHandlers({
  getSession: dependencies.getOrderSession ?? (async (request) => {
    const auth = await getAuth();
    return auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });
  }),
  buyExecutionService: dependencies.buyExecutionService ?? createPersistedBuyExecutionService(orderEligibilityService),
  sellExecutionService: dependencies.sellExecutionService ?? createPersistedSellExecutionService(orderEligibilityService),
});

app.get("/api/auth/session", async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  if (!isDatabaseConnected()) {
    response.status(503).json({ error: "auth_unavailable" });
    return;
  }

  try {
    const auth = await getAuth();
    const result = await auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });

    if (!result) {
      response.status(401).json({ authenticated: false, session: null, user: null });
      return;
    }

    response.status(200).json({
      authenticated: true,
      session: {
        id: result.session.id,
        userId: result.session.userId,
        expiresAt: result.session.expiresAt,
        createdAt: result.session.createdAt,
        updatedAt: result.session.updatedAt,
      },
      user: mapAuthProfile(result.user),
    });
  } catch {
    response.status(503).json({ error: "auth_unavailable" });
  }
});

let betterAuthHandler: ReturnType<typeof toNodeHandler> | undefined;
app.all("/api/auth/*splat", async (request, response) => {
  if (!isDatabaseConnected()) {
    response.status(503).json({ error: "auth_unavailable" });
    return;
  }

  try {
    const auth = await getAuth();
    betterAuthHandler ??= toNodeHandler(auth);
    await betterAuthHandler(request, response);
  } catch {
    if (!response.headersSent) {
      response.status(503).json({ error: "auth_unavailable" });
    }
  }
});

app.use(express.json({ limit: "16kb" }));

app.get("/api/portfolio", createGetPortfolioHandler({
  isDatabaseConnected,
  getSession: async (request) => {
    const auth = await getAuth();
    return auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });
  },
  initializePortfolio,
}));

app.get("/api/market-data/quote", marketDataHandlers.getQuote);
app.get("/api/market-data/candles", marketDataHandlers.getCandles);

app.post("/api/orders/buy", orderHandlers.authenticate, orderHandlers.buy);
app.post("/api/orders/sell", orderHandlers.authenticate, orderHandlers.sell);

app.get("/api/health", (_request, response) => {
  response.status(200).json({ status: "ok" });
});

app.get("/api/ready", (_request, response) => {
  const ready = isDatabaseConnected();
  response.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
  });
});

app.use((error: unknown, _request: Request, response: express.Response, _next: express.NextFunction) => {
  response.setHeader("Cache-Control", "no-store");
  if (typeof error === "object" && error !== null && "type" in error && error.type === "entity.parse.failed") {
    response.status(400).json({ error: "invalid_json" });
    return;
  }
  response.status(500).json({ error: "internal_error" });
});

return app;
}

export const app = createApp();

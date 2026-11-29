import express, { type Request } from "express";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { getAuth } from "./auth.js";
import { isDatabaseConnected } from "./database.js";
import { mapAuthProfile } from "./profile.js";
import { initializePortfolio } from "./services/portfolio-initialization.service.js";
import {
  createGetPortfolioHandler,
  createGetPortfolioPositionsHandler,
} from "./routes/portfolio.route.js";
import { createMarketDataRouteHandlers } from "./routes/market-data.route.js";
import { createWatchlistRouteHandlers } from "./routes/watchlist.route.js";
import {
  createLimitOrderRouteHandlers,
  type ConditionalOrderMonitoringStatus,
} from "./routes/limit-order.route.js";
import { createHistoryRouteHandlers } from "./routes/history.route.js";
import { createPriceAlertRouteHandlers } from "./routes/price-alert.route.js";
import { createNotificationRouteHandlers } from "./routes/notification.route.js";
import {
  createOrderRouteHandlers,
  type BuyOrderExecutionService,
  type SellOrderExecutionService,
} from "./routes/order.route.js";
import {
  createMarketDataService,
  type MarketDataProvider,
} from "./services/market-data.service.js";
import { createMarketOrderEligibilityService, type MarketOrderEligibilityService } from "./services/market-order-eligibility.service.js";
import { createPersistedBuyExecutionService } from "./services/buy-execution.service.js";
import { createPersistedSellExecutionService } from "./services/sell-execution.service.js";
import { createHistoryService, type HistoryService } from "./services/history.service.js";
import { historyPersistence } from "./services/history-persistence.service.js";
import { positionPersistence } from "./services/position-persistence.service.js";
import { createWatchlistService, type WatchlistService } from "./services/watchlist.service.js";
import { watchlistRepository } from "./services/watchlist-persistence.service.js";
import { createPriceAlertService, type PriceAlertService } from "./services/price-alert.service.js";
import { priceAlertPersistence } from "./services/price-alert-persistence.service.js";
import { createNotificationService, type NotificationService } from "./services/notification.service.js";
import { notificationPersistence } from "./services/notification-persistence.service.js";
import { limitOrderService as persistedLimitOrderService } from "./services/limit-order-persistence.service.js";
import type { LimitOrderService } from "./services/limit-order.service.js";
import { InMemoryQuoteCache, type QuoteCache } from "./services/market-data-quote-cache.js";
import { createConfiguredMarketDataProvider } from "./providers/market-data-provider.js";
import { publishWatchlistChanged } from "./services/realtime-event-publisher.js";

export function createApp(dependencies: {
  marketDataProvider?: MarketDataProvider;
  marketDataCache?: QuoteCache;
  getMarketDataSession?: (request: Request) => Promise<{ user: { id: string } } | null>;
  getOrderSession?: (request: Request) => Promise<{ user: { id: string } } | null>;
  getWatchlistSession?: (request: Request) => Promise<{ user: { id: string } } | null>;
  watchlistService?: WatchlistService;
  buyExecutionService?: BuyOrderExecutionService;
  sellExecutionService?: SellOrderExecutionService;
  limitOrderService?: LimitOrderService;
  getConditionalOrderMonitoringStatus?: (
    instrument: Readonly<{ exchange: string; symbol: string }>,
  ) => Promise<ConditionalOrderMonitoringStatus>;
  marketOrderEligibilityService?: MarketOrderEligibilityService;
  historyService?: HistoryService;
  priceAlertService?: PriceAlertService;
  notificationService?: NotificationService;
} = {}) {
const app = express();
app.disable("x-powered-by");
const getOrderSession = dependencies.getOrderSession ?? (async (request: Request) => {
  const auth = await getAuth();
  return auth.api.getSession({
    headers: fromNodeHeaders(request.headers),
    query: { disableRefresh: true },
  });
});

const marketDataCache = dependencies.marketDataCache ?? new InMemoryQuoteCache();
const marketDataService = createMarketDataService(
  dependencies.marketDataProvider ?? createConfiguredMarketDataProvider(),
  { cache: marketDataCache },
);
app.locals.marketDataCache = marketDataCache;
app.locals.marketDataService = marketDataService;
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
const orderEligibilityService = dependencies.marketOrderEligibilityService ?? createMarketOrderEligibilityService({
  fetchQuote: (instrument) => marketDataService.fetchQuote(instrument),
});
app.locals.marketOrderEligibilityService = orderEligibilityService;
const orderHandlers = createOrderRouteHandlers({
  getSession: getOrderSession,
  buyExecutionService: dependencies.buyExecutionService ?? createPersistedBuyExecutionService(orderEligibilityService),
  sellExecutionService: dependencies.sellExecutionService ?? createPersistedSellExecutionService(orderEligibilityService),
});
const activeLimitOrderService = dependencies.limitOrderService ?? persistedLimitOrderService;
app.locals.limitOrderService = activeLimitOrderService;
const historyHandlers = createHistoryRouteHandlers({
  getSession: getOrderSession,
  historyService: dependencies.historyService ?? createHistoryService({
    persistence: historyPersistence,
    refreshExpiredOrders: (userId) => activeLimitOrderService.refreshExpiredOrders(userId),
  }),
});
const activeWatchlistService = dependencies.watchlistService ?? createWatchlistService(
  watchlistRepository,
  () => new Date(),
  publishWatchlistChanged,
);
app.locals.watchlistService = activeWatchlistService;
const watchlistHandlers = createWatchlistRouteHandlers({
  getSession: dependencies.getWatchlistSession ?? (async (request) => {
    const auth = await getAuth();
    return auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });
  }),
  watchlistService: activeWatchlistService,
});
const activePriceAlertService = dependencies.priceAlertService ?? createPriceAlertService(priceAlertPersistence);
app.locals.priceAlertService = activePriceAlertService;
const priceAlertHandlers = createPriceAlertRouteHandlers({
  getSession: getOrderSession,
  priceAlertService: activePriceAlertService,
});
const limitOrderHandlers = createLimitOrderRouteHandlers({
  getSession: getOrderSession,
  limitOrderService: activeLimitOrderService,
  getConditionalOrderMonitoringStatus: (instrument) => {
    if (dependencies.getConditionalOrderMonitoringStatus) {
      return dependencies.getConditionalOrderMonitoringStatus(instrument);
    }
    const readStatus = app.locals.getConditionalOrderMonitoringStatus;
    return typeof readStatus === "function"
      ? readStatus(instrument)
      : Promise.resolve("status_unavailable");
  },
});
const notificationHandlers = createNotificationRouteHandlers({
  getSession: getOrderSession,
  notificationService: dependencies.notificationService ?? createNotificationService(notificationPersistence),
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
app.get("/api/portfolio/positions", createGetPortfolioPositionsHandler({
  isDatabaseConnected,
  getSession: getOrderSession,
  listPositions: (userId) => positionPersistence.listForUserReadOnly(userId),
}));

app.get("/api/market-data/quote", marketDataHandlers.getQuote);
app.get("/api/market-data/candles", marketDataHandlers.getCandles);

app.get("/api/watchlists", watchlistHandlers.list);
app.post("/api/watchlists", watchlistHandlers.create);
app.patch("/api/watchlists/order", watchlistHandlers.reorderWatchlists);
app.get("/api/watchlists/:watchlistId", watchlistHandlers.get);
app.patch("/api/watchlists/:watchlistId", watchlistHandlers.rename);
app.delete("/api/watchlists/:watchlistId", watchlistHandlers.remove);
app.post("/api/watchlists/:watchlistId/instruments", watchlistHandlers.addInstrument);
app.delete("/api/watchlists/:watchlistId/instruments", watchlistHandlers.removeInstrument);
app.patch("/api/watchlists/:watchlistId/instruments/order", watchlistHandlers.reorderInstruments);

app.get("/api/price-alerts", priceAlertHandlers.list);
app.post("/api/price-alerts", priceAlertHandlers.create);
app.get("/api/price-alerts/:alertId", priceAlertHandlers.get);
app.patch("/api/price-alerts/:alertId", priceAlertHandlers.update);
app.post("/api/price-alerts/:alertId/disable", priceAlertHandlers.disable);
app.post("/api/price-alerts/:alertId/enable", priceAlertHandlers.enable);
app.delete("/api/price-alerts/:alertId", priceAlertHandlers.cancel);

app.get("/api/notifications", notificationHandlers.list);
app.get("/api/notifications/unread-count", notificationHandlers.unreadCount);
app.post("/api/notifications/read-all", notificationHandlers.markAllRead);
app.patch("/api/notifications/:notificationId/read", notificationHandlers.markRead);

app.post("/api/orders/buy", orderHandlers.authenticate, orderHandlers.buy);
app.post("/api/orders/sell", orderHandlers.authenticate, orderHandlers.sell);
app.get("/api/orders", limitOrderHandlers.authenticate, limitOrderHandlers.list);
app.post("/api/orders/brackets", limitOrderHandlers.authenticate, limitOrderHandlers.createBracket);
app.get("/api/orders/brackets/:bracketId", limitOrderHandlers.authenticate, limitOrderHandlers.getBracket);
app.post("/api/orders/limit", limitOrderHandlers.authenticate, limitOrderHandlers.create);
app.post("/api/orders/stop-loss", limitOrderHandlers.authenticate, limitOrderHandlers.createStopLoss);
app.get("/api/orders/:orderId", limitOrderHandlers.authenticate, limitOrderHandlers.get);
app.delete("/api/orders/:orderId", limitOrderHandlers.authenticate, limitOrderHandlers.cancel);

app.get("/api/history/orders", historyHandlers.authenticate, historyHandlers.listOrders);
app.get("/api/history/orders/:orderId", historyHandlers.authenticate, historyHandlers.getOrder);
app.get("/api/history/trades", historyHandlers.authenticate, historyHandlers.listTrades);
app.get("/api/history/trades/:tradeId", historyHandlers.authenticate, historyHandlers.getTrade);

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

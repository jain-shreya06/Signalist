import "./environment.js";
import { app } from "./app.js";
import { fromNodeHeaders } from "better-auth/node";
import type { IncomingHttpHeaders } from "node:http";
import type { PipelineStage } from "mongoose";
import {
  connectToDatabase,
  disconnectFromDatabase,
  isDatabaseConnected,
  MissingMongoUriError,
} from "./database.js";
import { createFinnhubWebSocketAdapter } from "./providers/finnhub/finnhub-websocket.adapter.js";
import { createMarketDataStreamingService } from "./services/market-data-streaming.service.js";
import type { MarketDataService } from "./services/market-data.service.js";
import type { QuoteCache } from "./services/market-data-quote-cache.js";
import { getAuth } from "./auth.js";
import { getTrustedFrontendOrigins } from "./config/trusted-origins.js";
import { createRealtimeSocketService, type RealtimeSocketService } from "./realtime/socket-io.service.js";
import { notificationService } from "./services/notification.service.js";
import { realtimeEventPublisher } from "./services/realtime-event-publisher.js";
import type { WatchlistService } from "./services/watchlist.service.js";
import { backgroundJobPersistence, backgroundWorkerConfig } from "./services/background-job-persistence.service.js";
import { createBackgroundJobProcessor } from "./services/background-job-processor.service.js";
import { createBackgroundJobWorker } from "./services/background-job-worker.service.js";
import { createConditionalOrderExecutionService } from "./services/conditional-order-execution.service.js";
import {
  assertMongoTransactionSupport,
  MongoTransactionError,
  withMongoTransaction,
} from "./services/mongo-transaction.service.js";
import { orderLifecycle } from "./services/order-lifecycle.service.js";
import { portfolioPersistence } from "./services/portfolio-persistence.service.js";
import { positionPersistence } from "./services/position-persistence.service.js";
import { priceAlertPersistence } from "./services/price-alert-persistence.service.js";
import type { LimitOrderService } from "./services/limit-order.service.js";
import type { PriceAlertService } from "./services/price-alert.service.js";
import {
  DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS,
  type MarketOrderEligibilityService,
} from "./services/market-order-eligibility.service.js";
import { Order } from "./models/order.model.js";
import type { ConditionalOrderMonitoringStatus } from "./routes/limit-order.route.js";
import type {
  InstrumentIdentity,
  MarketDataPriceEvent,
} from "./domain/market-data/market-data.types.js";

const realtimeServiceReference: { current?: RealtimeSocketService } = {};
const marketDataService = app.locals.marketDataService as MarketDataService;
const activeLimitOrderService = app.locals.limitOrderService as LimitOrderService;
const activePriceAlertService = app.locals.priceAlertService as PriceAlertService;
const marketOrderEligibilityService = app.locals.marketOrderEligibilityService as MarketOrderEligibilityService;
const marketDataStreamingService = createMarketDataStreamingService(
  createFinnhubWebSocketAdapter({
    enabled: process.env.MARKET_DATA_STREAMING_ENABLED === "true",
    token: process.env.FINNHUB_API_TOKEN,
    mappings: [],
    entitlements: [],
  }),
  app.locals.marketDataCache as QuoteCache,
  realtimeEventPublisher,
  {
    ...(backgroundWorkerConfig.enabled
      ? {
          persistEvent: (event: MarketDataPriceEvent, scheduledAt: Date) =>
            backgroundJobPersistence.enqueueMarketDataEvent(event, scheduledAt),
        }
      : {}),
    onStatus(status) {
      realtimeServiceReference.current?.updateMarketDataStatus(status);
      if (status.state === "disabled" || status.state === "error") {
        console.info(`Market-data streaming ${status.state}: ${status.reason ?? "unavailable"}.`);
      }
    },
  },
);
const conditionalOrderExecutionService = createConditionalOrderExecutionService({
  findOrderById: (orderId, session) => {
    let query = Order.findById(orderId);
    if (session) query = query.session(session);
    return query.exec();
  },
  withTransaction: withMongoTransaction,
  orderLifecycle,
  portfolio: portfolioPersistence,
  positions: positionPersistence,
  eligibility: marketOrderEligibilityService,
  queue: backgroundJobPersistence,
  getCachedPriceSnapshot: (instrument) => marketDataStreamingService.getCachedPriceSnapshot(instrument),
  leaseMilliseconds: backgroundWorkerConfig.leaseMs,
});
const backgroundJobProcessor = createBackgroundJobProcessor({
  queue: backgroundJobPersistence,
  limitOrderService: activeLimitOrderService,
  priceAlertService: activePriceAlertService,
  priceAlertPersistence,
  processConditionalOrder: (claim, orderId, event) =>
    conditionalOrderExecutionService.processClaimedOrderEvaluation(claim, orderId, event),
  orderLifecycle,
  withTransaction: withMongoTransaction,
  maxEventFanout: backgroundWorkerConfig.maxEventFanout,
  leaseMilliseconds: backgroundWorkerConfig.leaseMs,
});

let lastExpiryOrderId: string | undefined;
let lastConditionalSubscriptionInstrument: InstrumentIdentity | undefined;
const activeOrderSubscriptions = new Map<string, InstrumentIdentity>();
const ORDER_QUEUE_SUBSCRIPTION_OWNER = "background-order-queue";

function instrumentKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

async function reconcileConditionalOrderSubscriptions(): Promise<void> {
  const now = new Date();
  const loadCandidates = async (after?: InstrumentIdentity) => {
    const pipeline: PipelineStage[] = [
      {
        $match: {
          orderType: { $in: ["LIMIT", "STOP_LOSS"] },
          status: "PENDING",
          bracketRole: { $exists: false },
          bracketId: { $exists: false },
          bracketTakeProfitOrderId: { $exists: false },
          bracketStopLossOrderId: { $exists: false },
          bracketParentOrderId: { $exists: false },
          bracketOcoPeerOrderId: { $exists: false },
          bracketActive: { $exists: false },
          $or: [
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: now } },
          ],
        },
      },
      { $group: { _id: { exchange: "$exchange", symbol: "$symbol" } } },
    ];
    if (after) {
      pipeline.push({
        $match: {
          $or: [
            { "_id.exchange": { $gt: after.exchange } },
            { "_id.exchange": after.exchange, "_id.symbol": { $gt: after.symbol } },
          ],
        },
      });
    }
    pipeline.push(
      { $sort: { "_id.exchange": 1, "_id.symbol": 1 } },
      { $limit: backgroundWorkerConfig.maxInstrumentSubscriptions },
    );
    return Order.aggregate<{ _id: InstrumentIdentity }>(pipeline).exec();
  };
  let candidates = await loadCandidates(lastConditionalSubscriptionInstrument);
  if (candidates.length === 0 && lastConditionalSubscriptionInstrument) {
    lastConditionalSubscriptionInstrument = undefined;
    candidates = await loadCandidates();
  }
  const lastCandidate = candidates[candidates.length - 1];
  if (lastCandidate) lastConditionalSubscriptionInstrument = lastCandidate._id;

  const required = new Map<string, InstrumentIdentity>();
  for (const candidate of candidates) {
    const identity = candidate._id;
    const key = instrumentKey(identity);
    required.set(key, identity);
  }
  for (const [key, identity] of activeOrderSubscriptions) {
    if (required.has(key)) continue;
    if (await marketDataStreamingService.releaseConsumer(identity, ORDER_QUEUE_SUBSCRIPTION_OWNER)) {
      activeOrderSubscriptions.delete(key);
    }
  }
  for (const [key, identity] of required) {
    if (activeOrderSubscriptions.has(key)) continue;
    const retained = await marketDataStreamingService.retainConsumer(identity, ORDER_QUEUE_SUBSCRIPTION_OWNER);
    if (retained) activeOrderSubscriptions.set(key, identity);
  }
}

async function getConditionalOrderMonitoringStatus(
  instrument: InstrumentIdentity,
): Promise<ConditionalOrderMonitoringStatus> {
  if (!backgroundWorkerConfig.enabled) return "worker_disabled";
  const streamStatus = marketDataStreamingService.getStatus();
  if (streamStatus.state !== "connected") {
    return streamStatus.state === "connecting" || streamStatus.state === "reconnecting"
      ? "provider_disconnected"
      : "provider_unavailable";
  }
  if (!activeOrderSubscriptions.has(instrumentKey(instrument))) return "not_currently_subscribed";
  const snapshot = await marketDataStreamingService.getCachedPriceSnapshot(instrument);
  if (
    !snapshot || snapshot.freshness !== "fresh" ||
    snapshot.event.dataMode !== "realtime" ||
    Date.now() - snapshot.event.providerAt.getTime() > DEFAULT_EXECUTION_QUOTE_MAX_AGE_MS
  ) return "waiting_for_fresh_quote";
  return "fresh_data_available";
}

async function recoverPendingOrderExpiryJobs(): Promise<void> {
  const filter = {
    orderType: { $in: ["LIMIT", "STOP_LOSS"] },
    status: "PENDING",
    expiresAt: { $exists: true },
    ...(lastExpiryOrderId ? { _id: { $gt: lastExpiryOrderId } } : {}),
  };
  const orders = await Order.find(filter)
    .select({ _id: 1, expiresAt: 1 })
    .sort({ _id: 1 })
    .limit(backgroundWorkerConfig.maxEventFanout)
    .lean()
    .exec();
  if (orders.length === 0) {
    lastExpiryOrderId = undefined;
    await reconcileConditionalOrderSubscriptions();
    return;
  }
  for (const order of orders) {
    lastExpiryOrderId = order._id.toString();
    if (!(order.expiresAt instanceof Date) || !Number.isSafeInteger(order.expiresAt.getTime())) continue;
    await backgroundJobPersistence.enqueueOrderExpiry(order._id.toString(), order.expiresAt);
  }
  await reconcileConditionalOrderSubscriptions();
}

const backgroundJobWorker = createBackgroundJobWorker({
  queue: backgroundJobPersistence,
  processor: backgroundJobProcessor,
  config: backgroundWorkerConfig,
  recoverPendingJobs: recoverPendingOrderExpiryJobs,
});
const realtimeSocketService = createRealtimeSocketService({
  getSession: async (headers: IncomingHttpHeaders) => {
    if (!isDatabaseConnected()) throw new Error("Authentication is unavailable.");
    const auth = await getAuth();
    const result = await auth.api.getSession({
      headers: fromNodeHeaders(headers),
      query: { disableRefresh: true },
    });
    return result
      ? { user: { id: result.user.id }, session: { expiresAt: result.session.expiresAt } }
      : null;
  },
  streamingService: marketDataStreamingService,
  eventPublisher: realtimeEventPublisher,
  notificationService,
  watchlistService: app.locals.watchlistService as WatchlistService,
  getCachedQuoteSnapshot: (instrument) => marketDataService.getCachedQuoteSnapshot(instrument),
});
realtimeServiceReference.current = realtimeSocketService;
app.locals.marketDataEventPublisher = realtimeEventPublisher;
app.locals.marketDataStreamingService = marketDataStreamingService;
app.locals.realtimeSocketService = realtimeSocketService;
app.locals.getConditionalOrderMonitoringStatus = getConditionalOrderMonitoringStatus;

function readPort(value: string | undefined): number {
  if (value === undefined || value === "") return 4000;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535.");
  }
  return port;
}

const port = readPort(process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
const RETRY_DELAY_MS = 10_000;

let shutdownStarted = false;
let retryTimer: NodeJS.Timeout | undefined;

const server = app.listen(port, host, () => {
  console.log(`Signalist API listening on http://${host}:${port}`);
  void connectToDatabaseAndStartRuntime().catch(handleDatabaseConnectionFailure);
});

try {
  realtimeSocketService.attach(server, getTrustedFrontendOrigins());
} catch (error) {
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error(`Socket.IO initialization failed (${errorName}); HTTP APIs remain available.`);
}

function handleDatabaseConnectionFailure(error: unknown): void {
  if (error instanceof MissingMongoUriError) {
    console.error("MongoDB is not configured; readiness will remain unavailable.");
    return;
  }
  if (shutdownStarted || retryTimer) return;

  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void connectToDatabaseAndStartRuntime().catch(handleDatabaseConnectionFailure);
  }, RETRY_DELAY_MS);
  retryTimer.unref();
}

async function connectToDatabaseAndStartRuntime(): Promise<void> {
  await connectToDatabase();
  await backgroundJobPersistence.prepare();
  if (backgroundWorkerConfig.enabled) {
    try {
      await assertMongoTransactionSupport();
    } catch (error) {
      if (error instanceof MongoTransactionError && error.code === "transaction_unsupported") {
        console.error("Background job worker and market-data ingestion remain disabled because MongoDB transactions are unsupported.");
        return;
      }
      throw error;
    }
  }
  await marketDataStreamingService.start();
  await backgroundJobWorker.start();
}

function shutdown(signal: NodeJS.Signals): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  if (retryTimer) clearTimeout(retryTimer);

  console.log(`Received ${signal}; shutting down Signalist API.`);
  void (async () => {
    const socketAttached = realtimeSocketService.closesHttpServer();
    let socketClosed = false;
    try {
      await backgroundJobWorker.close();
    } catch {
      console.error("Background job worker failed to stop cleanly.");
      process.exitCode = 1;
    }
    try {
      await realtimeSocketService.close();
      socketClosed = true;
    } catch {
      console.error("Socket.IO failed to close cleanly.");
      process.exitCode = 1;
    }
    try {
      await marketDataStreamingService.close();
    } catch {
      console.error("Market-data streaming failed to close cleanly.");
      process.exitCode = 1;
    }

    if (!socketAttached || !socketClosed) {
      await new Promise<void>((resolve) => {
        server.close((serverError) => {
          if (serverError) {
            console.error("HTTP server failed to close cleanly.");
            process.exitCode = 1;
          }
          resolve();
        });
      });
    }

    try {
      await disconnectFromDatabase();
      console.log("Signalist API shutdown complete.");
    } catch (error: unknown) {
      const errorName = error instanceof Error ? error.name : "UnknownError";
      console.error(`MongoDB disconnect failed (${errorName}).`);
      process.exitCode = 1;
    }
  })();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

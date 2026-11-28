import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { app } from "./app.js";
import {
  connectToDatabase,
  disconnectFromDatabase,
  MissingMongoUriError,
} from "./database.js";
import { createFinnhubWebSocketAdapter } from "./providers/finnhub/finnhub-websocket.adapter.js";
import { InMemoryMarketDataEventPublisher, createMarketDataStreamingService } from "./services/market-data-streaming.service.js";
import type { QuoteCache } from "./services/market-data-quote-cache.js";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

const marketDataEventPublisher = new InMemoryMarketDataEventPublisher((error) => {
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error(`Market-data event consumer failed (${errorName}).`);
});
const marketDataStreamingService = createMarketDataStreamingService(
  createFinnhubWebSocketAdapter({
    enabled: process.env.MARKET_DATA_STREAMING_ENABLED === "true",
    token: process.env.FINNHUB_API_TOKEN,
    mappings: [],
    entitlements: [],
  }),
  app.locals.marketDataCache as QuoteCache,
  marketDataEventPublisher,
  {
    onStatus(status) {
      if (status.state === "disabled" || status.state === "error") {
        console.info(`Market-data streaming ${status.state}: ${status.reason ?? "unavailable"}.`);
      }
    },
  },
);
app.locals.marketDataEventPublisher = marketDataEventPublisher;
app.locals.marketDataStreamingService = marketDataStreamingService;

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
  void marketDataStreamingService.start();
  void connectToDatabase().catch(handleDatabaseConnectionFailure);
});

function handleDatabaseConnectionFailure(error: unknown): void {
  if (error instanceof MissingMongoUriError) {
    console.error("MongoDB is not configured; readiness will remain unavailable.");
    return;
  }
  if (shutdownStarted || retryTimer) return;

  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void connectToDatabase().catch(handleDatabaseConnectionFailure);
  }, RETRY_DELAY_MS);
  retryTimer.unref();
}

function shutdown(signal: NodeJS.Signals): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  if (retryTimer) clearTimeout(retryTimer);

  console.log(`Received ${signal}; shutting down Signalist API.`);
  void marketDataStreamingService.close().catch(() => {
    console.error("Market-data streaming failed to close cleanly.");
    process.exitCode = 1;
  }).finally(() => {
    server.close((serverError) => {
      if (serverError) {
        console.error("HTTP server failed to close cleanly.");
        process.exitCode = 1;
      }

      void disconnectFromDatabase()
        .then(() => console.log("Signalist API shutdown complete."))
        .catch((error: unknown) => {
          const errorName = error instanceof Error ? error.name : "UnknownError";
          console.error(`MongoDB disconnect failed (${errorName}).`);
          process.exitCode = 1;
        });
      });
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

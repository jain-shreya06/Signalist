import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import type { NotificationRecord } from "../server/src/domain/notifications.ts";
import type { InstrumentIdentity, MarketDataPriceEvent } from "../server/src/domain/market-data/market-data.types.ts";
import { InMemoryMarketDataEventPublisher, type MarketDataStreamingService } from "../server/src/services/market-data-streaming.service.ts";
import type { CachedMarketDataPriceSnapshot } from "../server/src/services/market-data-streaming.service.ts";
import type { NotificationService } from "../server/src/services/notification.service.ts";
import { createRealtimeSocketService } from "../server/src/realtime/socket-io.service.ts";

const TRUSTED_ORIGIN = "http://127.0.0.1:5173";

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function createHarness(options: { subscribeSucceeds?: boolean; cachedSnapshot?: CachedMarketDataPriceSnapshot } = {}) {
  const httpServer = createServer();
  const eventPublisher = new InMemoryMarketDataEventPublisher();
  const subscribeCalls: InstrumentIdentity[] = [];
  const unsubscribeCalls: InstrumentIdentity[] = [];
  const streamingService = {
    async subscribe(instrument: InstrumentIdentity) {
      subscribeCalls.push(instrument);
      return options.subscribeSucceeds ?? false;
    },
    async unsubscribe(instrument: InstrumentIdentity) {
      unsubscribeCalls.push(instrument);
      return true;
    },
    async getCachedPriceSnapshot() {
      return options.cachedSnapshot;
    },
    getPriceEventFreshness(event: { providerAt: Date }) {
      const freshUntil = new Date(event.providerAt.getTime() + 45_000);
      return { freshness: "fresh" as const, freshUntil };
    },
    getStatus() {
      return { state: "disabled" as const, reason: "provider_coverage_unverified" as const, attempt: 0 };
    },
  } as unknown as MarketDataStreamingService;
  const notificationService = {
    async unreadCount() {
      return { kind: "counted" as const, unreadCount: 0 };
    },
  } as unknown as NotificationService;
  const realtime = createRealtimeSocketService({
    async getSession(headers) {
      if (headers.cookie === "signalist_session=user-a") {
        return { user: { id: "user-a" }, session: { expiresAt: new Date(Date.now() + 60_000) } };
      }
      return null;
    },
    streamingService,
    eventPublisher,
    notificationService,
    watchlistService: {
      async listInstrumentIdentities(userId: string) {
        return {
          success: true as const,
          value: userId === "user-a" ? [{ exchange: "NSE" as const, symbol: "RELIANCE" }] : [],
        };
      },
    } as never,
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address() as AddressInfo;
  realtime.attach(httpServer, [TRUSTED_ORIGIN]);

  return {
    httpServer,
    realtime,
    eventPublisher,
    subscribeCalls,
    unsubscribeCalls,
    url: `http://127.0.0.1:${address.port}`,
  };
}

function clientSocket(url: string, cookie: string, auth?: Record<string, unknown>): ClientSocket {
  return createClient(url, {
    path: "/socket.io",
    autoConnect: false,
    reconnection: false,
    timeout: 2_000,
    withCredentials: true,
    auth,
    extraHeaders: { Origin: TRUSTED_ORIGIN, Cookie: cookie },
  });
}

function connect(socket: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Socket connection timed out.")), 3_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.connect();
  });
}

function waitForEvent(socket: ClientSocket, name: string): Promise<unknown> {
  return new Promise((resolve) => socket.once(name, resolve));
}

async function cleanup(t: TestContext, harness: Harness, sockets: ClientSocket[]): Promise<void> {
  t.after(() => {
    for (const socket of sockets) socket.disconnect();
    return harness.realtime.close();
  });
}

function notification(userId: string, sourceEventId: string): NotificationRecord {
  return {
    id: `notification-${userId}`,
    userId,
    category: "ORDER_LIFECYCLE",
    eventType: "ORDER_PLACED",
    title: "Order placed",
    message: "A paper order was placed.",
    isRead: false,
    createdAt: new Date("2026-11-28T10:00:00.000Z"),
    readAt: null,
    sourceEventId,
    relatedResourceType: "ORDER",
    relatedResourceId: "64b000000000000000000001",
  };
}

test("Socket.IO rejects missing sessions and ignores a client-supplied user identity", async (t) => {
  const harness = await createHarness();
  const sockets: ClientSocket[] = [];
  await cleanup(t, harness, sockets);

  const unauthenticated = clientSocket(harness.url, "", { userId: "user-a" });
  sockets.push(unauthenticated);
  const rejected = new Promise<Error>((resolve) => unauthenticated.once("connect_error", resolve));
  unauthenticated.connect();
  const error = await rejected;
  assert.equal((error as Error & { data?: { code?: string } }).data?.code, "unauthorized");

  const authenticated = clientSocket(harness.url, "signalist_session=user-a", { userId: "user-b" });
  sockets.push(authenticated);
  const ready = waitForEvent(authenticated, "realtime:ready");
  await connect(authenticated);
  await ready;

  const delivered: string[] = [];
  authenticated.on("notifications:available", (event: unknown) => {
    if (typeof event === "object" && event !== null && "payload" in event) {
      const payload = (event as { payload: { notificationId?: string } }).payload;
      if (typeof payload.notificationId === "string") delivered.push(payload.notificationId);
    }
  });
  harness.eventPublisher.publishNotification(notification("user-b", "source-b"));
  harness.eventPublisher.publishNotification(notification("user-a", "source-a"));
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.deepEqual(delivered, ["notification-user-a"]);
});

test("market subscriptions validate identity, fail closed, and report a missing cached snapshot", async (t) => {
  const harness = await createHarness({ subscribeSucceeds: true });
  const sockets: ClientSocket[] = [];
  await cleanup(t, harness, sockets);
  const socket = clientSocket(harness.url, "signalist_session=user-a");
  sockets.push(socket);
  const ready = waitForEvent(socket, "realtime:ready");
  await connect(socket);
  await ready;

  const invalidResult = await new Promise<Record<string, unknown>>((resolve) => {
    socket.emit("market-data:subscribe", {
      exchange: "NSE",
      symbol: "RELIANCE",
      userId: "user-b",
    }, resolve);
  });
  assert.equal(invalidResult.code, "invalid_payload");
  assert.equal(harness.subscribeCalls.length, 0);

  const subscriptionResult = await new Promise<Record<string, unknown>>((resolve) => {
    socket.emit("market-data:subscribe", { exchange: "NSE", symbol: "RELIANCE" }, resolve);
  });
  assert.equal(subscriptionResult.ok, true);
  assert.equal(subscriptionResult.snapshotAvailable, false);
  assert.equal(subscriptionResult.snapshotState, "unavailable");
  assert.deepEqual(harness.subscribeCalls, [{ exchange: "NSE", symbol: "RELIANCE" }]);

  const secondSocket = clientSocket(harness.url, "signalist_session=user-a");
  sockets.push(secondSocket);
  const secondReady = waitForEvent(secondSocket, "realtime:ready");
  await connect(secondSocket);
  await secondReady;
  const secondSubscription = await new Promise<Record<string, unknown>>((resolve) => {
    secondSocket.emit("market-data:subscribe", { exchange: "NSE", symbol: "RELIANCE" }, resolve);
  });
  assert.equal(secondSubscription.ok, true);
  assert.equal(harness.subscribeCalls.length, 1);

  const unauthorizedSubscription = await new Promise<Record<string, unknown>>((resolve) => {
    socket.emit("market-data:subscribe", { exchange: "BSE", symbol: "RELIANCE" }, resolve);
  });
  assert.equal(unauthorizedSubscription.code, "not_in_watchlist");
  assert.equal(harness.subscribeCalls.length, 1);

  const unsubscribeResult = await new Promise<Record<string, unknown>>((resolve) => {
    socket.emit("market-data:unsubscribe", { exchange: "NSE", symbol: "RELIANCE" }, resolve);
  });
  assert.equal(unsubscribeResult.ok, true);
  assert.equal(harness.unsubscribeCalls.length, 0);
  const secondUnsubscribe = await new Promise<Record<string, unknown>>((resolve) => {
    secondSocket.emit("market-data:unsubscribe", { exchange: "NSE", symbol: "RELIANCE" }, resolve);
  });
  assert.equal(secondUnsubscribe.ok, true);
  assert.deepEqual(harness.unsubscribeCalls, [{ exchange: "NSE", symbol: "RELIANCE" }]);
});

test("an authorized user can receive a valid cached snapshot when the provider cannot start a subscription", async (t) => {
  const providerAt = new Date(Date.now() - 1_000);
  const receivedAt = new Date();
  const event: MarketDataPriceEvent = {
    instrument: { exchange: "NSE", symbol: "RELIANCE" },
    currency: "INR",
    pricePaise: 250_025,
    providerAt,
    receivedAt,
    providerId: "mock-stream",
    dataMode: "realtime",
    eventId: "cached-event",
  };
  const harness = await createHarness({
    cachedSnapshot: {
      event,
      freshness: "fresh",
      freshUntil: new Date(providerAt.getTime() + 45_000),
    },
  });
  const sockets: ClientSocket[] = [];
  await cleanup(t, harness, sockets);
  const socket = clientSocket(harness.url, "signalist_session=user-a");
  sockets.push(socket);
  const ready = waitForEvent(socket, "realtime:ready");
  await connect(socket);
  await ready;
  const update = waitForEvent(socket, "market-data:update") as Promise<Record<string, unknown>>;
  const acknowledgement = new Promise<Record<string, unknown>>((resolve) => {
    socket.emit("market-data:subscribe", { exchange: "NSE", symbol: "RELIANCE" }, resolve);
  });
  const [result, snapshot] = await Promise.all([acknowledgement, update]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unsupported");
  assert.equal(result.snapshotAvailable, true);
  assert.equal(result.snapshotState, "available");
  const payload = (snapshot as { payload: Record<string, unknown> }).payload;
  assert.deepEqual(payload.instrument, { exchange: "NSE", symbol: "RELIANCE" });
  assert.equal(payload.pricePaise, 250_025);
  assert.equal(payload.providerAt, providerAt.toISOString());
  assert.equal(payload.receivedAt, receivedAt.toISOString());
  assert.equal(payload.freshness, "fresh");
});

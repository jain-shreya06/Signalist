import assert from "node:assert/strict";
import test from "node:test";
import type { InstrumentIdentity, MarketDataPriceEvent } from "../server/src/domain/market-data/market-data.types.ts";
import {
  InMemoryMarketDataEventPublisher,
  createMarketDataStreamingService,
  type MarketDataStreamProviderHandlers,
  type MarketDataStreamingProvider,
} from "../server/src/services/market-data-streaming.service.ts";
import { InMemoryQuoteCache } from "../server/src/services/market-data-quote-cache.ts";

const now = new Date("2026-11-28T10:00:00.000Z");
const instrument: InstrumentIdentity = { exchange: "NSE", symbol: "RELIANCE" };

function event(overrides: Partial<MarketDataPriceEvent> = {}): MarketDataPriceEvent {
  return {
    instrument,
    currency: "INR",
    pricePaise: 250_025,
    providerAt: new Date(now.getTime() - 1_000),
    receivedAt: new Date(now.getTime()),
    providerId: "mock-stream",
    providerInstrumentId: "NSE:RELIANCE",
    dataMode: "realtime",
    eventId: "event-1",
    ...overrides,
  };
}

class MockProvider implements MarketDataStreamingProvider {
  readonly providerId = "mock-stream";
  readonly subscribed: InstrumentIdentity[] = [];
  readonly unsubscribed: InstrumentIdentity[] = [];
  handlers: MarketDataStreamProviderHandlers | undefined;
  startCalls = 0;
  closeCalls = 0;

  async start(handlers: MarketDataStreamProviderHandlers): Promise<void> {
    this.startCalls += 1;
    this.handlers = handlers;
    handlers.onStatus({ state: "connected", attempt: 0 });
  }

  async subscribe(value: InstrumentIdentity): Promise<boolean> {
    this.subscribed.push(value);
    return true;
  }

  async unsubscribe(value: InstrumentIdentity): Promise<boolean> {
    this.unsubscribed.push(value);
    return true;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  emit(value: unknown) {
    return this.handlers?.onEvent(value);
  }
}

test("validated stream event updates the shared cache before normalized publication", async () => {
  const provider = new MockProvider();
  const cache = new InMemoryQuoteCache();
  const publisher = new InMemoryMarketDataEventPublisher();
  const published: MarketDataPriceEvent[] = [];
  publisher.subscribe((value) => published.push(value));
  const service = createMarketDataStreamingService(provider, cache, publisher, { clock: () => now });

  await service.start();
  assert.equal(await service.subscribe(instrument), true);
  await provider.emit(event());
  const cached = cache.getPriceEvent("mock-stream", instrument, now, 300_000);

  assert.equal(cached?.event.pricePaise, 250_025);
  assert.equal(published.length, 1);
  assert.deepEqual(Object.keys(published[0] ?? {}).sort(), [
    "dataMode", "currency", "eventId", "instrument", "pricePaise", "providerAt", "providerId",
    "providerInstrumentId", "receivedAt",
  ].sort());
  assert.equal("rawMessage" in (published[0] ?? {}), false);
  assert.equal(service.getStatus().state, "connected");
});

test("invalid, stale, future, duplicate, and out-of-order events never overwrite or republish", async () => {
  const provider = new MockProvider();
  const cache = new InMemoryQuoteCache();
  const publisher = new InMemoryMarketDataEventPublisher();
  const published: MarketDataPriceEvent[] = [];
  publisher.subscribe((value) => published.push(value));
  const service = createMarketDataStreamingService(provider, cache, publisher, { clock: () => now });
  await service.start();
  await service.subscribe(instrument);

  const first = event({ eventId: "new", providerAt: new Date(now.getTime() - 500) });
  await provider.emit(first);
  await provider.emit(first);
  await provider.emit(event({
    eventId: "old",
    pricePaise: 249_000,
    providerAt: new Date(now.getTime() - 1_000),
  }));
  await provider.emit(event({ eventId: "future", providerAt: new Date(now.getTime() + 1_000) }));
  await provider.emit(event({
    eventId: "received-future",
    receivedAt: new Date(now.getTime() + 1),
  }));
  await provider.emit(event({ eventId: "zero", pricePaise: 0 }));
  await provider.emit(event({
    eventId: "stale",
    providerAt: new Date(now.getTime() - 300_001),
  }));
  await provider.emit({});

  assert.equal(published.length, 1);
  assert.equal(cache.getPriceEvent("mock-stream", instrument, now, 300_000)?.event.eventId, "new");
});

test("concurrent duplicate events are serialized and published once", async () => {
  const provider = new MockProvider();
  const publisher = new InMemoryMarketDataEventPublisher();
  let published = 0;
  publisher.subscribe(() => { published += 1; });
  const service = createMarketDataStreamingService(provider, new InMemoryQuoteCache(), publisher, { clock: () => now });
  await service.start();
  await service.subscribe(instrument);

  const duplicate = event();
  await Promise.all([provider.emit(duplicate), provider.emit(duplicate)]);
  assert.equal(published, 1);
});

test("cache errors do not crash ingestion and normalized events are still published after the cache attempt", async () => {
  const provider = new MockProvider();
  const cache = new InMemoryQuoteCache();
  cache.setPriceEvent = () => { throw new Error("cache unavailable"); };
  const publisher = new InMemoryMarketDataEventPublisher();
  const published: MarketDataPriceEvent[] = [];
  publisher.subscribe((value) => published.push(value));
  const service = createMarketDataStreamingService(provider, cache, publisher, { clock: () => now });
  await service.start();
  await service.subscribe(instrument);

  await provider.emit(event());
  assert.equal(published.length, 1);
});

test("subscriptions validate canonical identity, deduplicate concurrent requests, and enforce a bound", async () => {
  const provider = new MockProvider();
  const service = createMarketDataStreamingService(provider, new InMemoryQuoteCache(), new InMemoryMarketDataEventPublisher(), {
    maxSubscriptions: 1,
  });
  await service.start();

  const [first, duplicate] = await Promise.all([
    service.subscribe(instrument),
    service.subscribe({ exchange: "NSE", symbol: "RELIANCE" }),
  ]);
  assert.equal(first, true);
  assert.equal(duplicate, true);
  assert.equal(provider.subscribed.length, 1);
  assert.equal(await service.subscribe({ exchange: "NYSE", symbol: "RELIANCE" }), false);
  assert.equal(await service.subscribe({ exchange: "BSE", symbol: "RELIANCE" }), false);
  assert.equal(await service.unsubscribe(instrument), true);
  assert.equal(provider.unsubscribed.length, 1);
  assert.equal(await service.unsubscribe(instrument), false);
});

test("internal publisher isolates consumer failures and passes defensive normalized copies", () => {
  const errors: unknown[] = [];
  const publisher = new InMemoryMarketDataEventPublisher((error) => errors.push(error));
  const received: MarketDataPriceEvent[] = [];
  publisher.subscribe(() => { throw new Error("consumer failed"); });
  publisher.subscribe((value) => received.push(value));
  const original = event();

  publisher.publish(original);
  assert.equal(errors.length, 1);
  assert.equal(received.length, 1);
  assert.notEqual(received[0]?.providerAt, original.providerAt);
  assert.notEqual(received[0]?.instrument, original.instrument);
});

test("internal publisher consumes rejected asynchronous handlers without unhandled failures", async () => {
  const errors: unknown[] = [];
  const publisher = new InMemoryMarketDataEventPublisher((error) => errors.push(error));
  publisher.subscribe(async () => {
    throw new Error("async consumer failed");
  });

  publisher.publish(event());
  await Promise.resolve();
  assert.equal(errors.length, 1);
});

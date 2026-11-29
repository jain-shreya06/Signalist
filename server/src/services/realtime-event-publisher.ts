import { randomUUID } from "node:crypto";
import { InMemoryMarketDataEventPublisher } from "./market-data-streaming.service.js";

export const realtimeEventPublisher = new InMemoryMarketDataEventPublisher((error) => {
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error(`Market-data and realtime event consumer failed (${errorName}).`);
});

export function publishWatchlistChanged(userId: string): void {
  realtimeEventPublisher.publishWatchlistChanged(userId, randomUUID(), new Date());
}

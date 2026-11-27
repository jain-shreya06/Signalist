# Day 2 Task 1 — Market-data service foundation

## Scope and current architecture

The active market-data path is provider-independent and limited to Indian equities on NSE/BSE. Canonical quotes and candles use INR, integer paise, whole-share volume units, explicit provider identity, timestamps, data mode, and freshness. No live market-data request or subscription was made as part of this task; provider entitlement and real-time NSE/BSE coverage remain unverified.

- `server/src/domain/market-data/market-data.types.ts` defines canonical instrument, quote, and historical-candle contracts.
- `server/src/domain/market-data/market-data.validation.ts` normalizes supported exchanges and symbols, converts provider rupee decimals to paise, validates timestamps, OHLC relationships, volume, quote freshness, and candle series.
- `server/src/services/market-data.service.ts` coordinates the provider port, canonical validation, eligible quote modes, quote caching, in-process request deduplication, bounded stale fallback, and stable service errors.
- `server/src/services/market-data-quote-cache.ts` defines the quote-cache port and its bounded in-memory implementation. The cache is injectable; the in-memory cache remains the default.
- `server/src/providers/finnhub/` implements one separate provider adapter with explicit instrument mappings, entitlement evidence checks, normalized quote/candle responses, timeouts, and sanitized provider errors. The service itself does not import Finnhub.
- `server/src/routes/market-data.route.ts` exposes authenticated, no-store quote and candle endpoints. The default application provider in `server/src/app.ts` returns `entitlement_unverified`, so missing configuration or evidence fails closed.
- `client/src/market-data/market-data-api.ts` validates API response contracts before the UI consumes quotes and historical candles.

The implemented service already reuses quote normalization, history retrieval, freshness and provenance checks, in-memory TTL/LRU behavior, same-process quote-request deduplication, stale fallback limits, and error mapping. Candle results are validated and chronologically sorted; candle caching and cross-process request deduplication are not implemented.

## Cache-port change

`QuoteCache.get` and `QuoteCache.set` accept synchronous results or `PromiseLike` results. The service awaits either form, allowing a future Redis adapter without coupling the service to Redis. An explicit provider ID is used to partition a shared cache by provider, exchange, and symbol; providers without an explicit ID retain an instance-local generated ID and therefore should not be used with a cross-process cache.

Cache reads are best-effort: a read error is treated as a cache miss, and cache writes are best-effort: a write error does not discard an otherwise valid provider response. If a cache read fails and the provider also fails, no stale quote can be served because the cached record was unavailable. Cache errors are not currently emitted through a logging/metrics hook.

When implementing Redis, preserve the current freshness semantics: distinguish the short fresh TTL from the maximum stale-retention window, use a stable provider ID in cache keys, serialize timestamps explicitly and rehydrate them as `Date` values, and let the service validate cached data before serving it. Redis connectivity, key layout, expiry behavior, and deployment configuration remain for the Redis task; no Redis client was added or connected here.

## WebSocket extension boundary

The current provider contract is pull-based (`fetchQuote` and `fetchCandles`); the Finnhub adapter is request/response and this task adds no streaming behavior. A later WebSocket task should define a provider-neutral subscription/publisher contract that emits canonical validated quotes, then have the transport consume that contract rather than importing a provider adapter or exposing provider credentials. Any live subscription must remain disabled or unavailable unless the provider, exchange, and data-mode entitlement are explicitly verified. No WebSocket server, client, or external provider call was added here.

## Tests and limitations

Focused fixture tests cover async cache sharing between service instances with a stable provider ID, cache read/write failure behavior, local deduplication, TTL, bounded eviction, freshness, stale fallback, provider mode checks, malformed data, and Finnhub mapping/normalization using injected mocks. They do not prove Redis behavior, cross-process locking, live market coverage, or provider entitlement. The default application provider remains fail-closed. Redis integration, candle caching, distributed deduplication, streaming subscriptions, and WebSocket delivery remain deferred to their respective tasks.
# Day 2, Task 3 — WebSocket Market-Data Ingestion

## Recovery assessment

Before this task, Signalist had authenticated REST quote/candle routes, canonical NSE/BSE instrument validation, a Finnhub REST adapter with explicit provider mappings and entitlement checks, quote freshness rules, and a bounded in-memory quote cache. The Express application already had a controlled HTTP/database startup and shutdown path. There was no streaming provider boundary, WebSocket adapter, normalized internal event publisher, streaming cache entry, or streaming-specific test/documentation.

The REST market-data service and provider contracts remain authoritative for REST retrieval. This task adds a separate streaming ingestion path without replacing that service or representing trade ticks as complete OHLC quotes.

## Finnhub protocol evidence and coverage limit

Reviewed Finnhub’s official [WebSocket documentation](https://finnhub.io/docs/api/websocket-trades) and [API documentation](https://finnhub.io/docs/api) on 2026-11-28. The documented connection is `wss://ws.finnhub.io?token=...`; its examples send JSON `subscribe` commands with a `symbol`. The trade stream is a `trade` message containing `data` entries with `s` (symbol), `p` (price), `t` (Unix milliseconds), `v` (volume), and optional `c` (conditions). Finnhub documents one connection per API key. The official references reviewed did not establish the exact `unsubscribe` frame; the adapter sends it only when the server configuration explicitly sets `unsubscribeVerified` after independent verification. The server runtime leaves that capability unset.

The trade documentation describes coverage for US stocks, forex, and crypto (the page headline also names US Full SIP and LSE); it does **not** establish NSE/BSE trade streaming or account entitlement. No NSE/BSE streaming mappings or entitlement evidence were present in this repository. Therefore the application’s default runtime passes no mappings or streaming entitlements, and the Finnhub adapter remains disabled with `provider_coverage_unverified` when streaming is requested. No NSE/BSE coverage or entitlement is claimed.

The adapter implements the documented transport/message shape behind a mockable socket factory, but it does not infer Indian provider symbols from canonical symbols. Enabling NSE/BSE requires independently verified provider coverage, explicit exchange-aware mappings, and corresponding server-side entitlement evidence in configuration. A test fixture marked `test-only` exercises protocol behavior only and is not evidence of provider access.

## Architecture and data flow

- `MarketDataStreamingProvider` in `server/src/services/market-data-streaming.service.ts` defines provider-independent connection, subscription, status, event, and close operations.
- `FinnhubWebSocketAdapter` in `server/src/providers/finnhub/finnhub-websocket.adapter.ts` owns Finnhub-specific URL authentication, JSON commands, trade-frame parsing, and explicit `providerInstrumentId` mapping.
- `MarketDataPriceEvent` is the normalized event: canonical exchange/symbol identity, INR paise, provider observation time, local receipt time, provider ID/instrument ID, data mode, and a stable event fingerprint. Raw provider messages and errors are not published.
- The ingestion service validates provider identity, canonical instrument identity, paise, timestamps, data mode, and event ID; rejects future/stale, duplicate, and older events; serializes processing per instrument; then attempts cache update before internal publication.
- The existing `InMemoryMarketDataEventPublisher` implements `MarketDataEventPublisher`; Task 4 extends this same publisher with realtime notification/read-state subscribers. Task 3 market-data subscribers remain available, and subscriber failures are isolated. The shared in-memory publisher is not a persistent broker or durable event queue.

## Cache and freshness

The stream and existing REST `MarketDataService` share the same `QuoteCache` instance created by `createApp`; no second cache object/system was introduced. The existing bounded `InMemoryQuoteCache` uses the same backing map and capacity for full quote and price-event variants, with a separate exchange-aware key for last-price events. The `QuoteCache` abstraction includes stream-event read/write methods so a future implementation can replace it without changing ingestion.

Only validated price events enter the cache. Stream cache writes compare provider observation timestamps and reject older values. `freshUntil` is derived from `providerAt + TTL`, not receipt time; receipt cannot extend the provider event’s freshness. The existing market-data maximum-staleness window is reused. Cache failures are caught so ingestion continues; after the failed cache attempt, a valid normalized event may still be published, and it is not misrepresented as cached.

## Instrument mapping and event validation

Subscriptions use the existing `validateInstrumentIdentity` and `validateProviderInstrumentMapping` conventions. A subscription requires a canonical NSE/BSE identity and an explicit provider mapping; provider strings from clients or unknown stream symbols are never accepted as instruments. Duplicate subscriptions are idempotent and subscription counts are bounded. The provider-independent boundary supports unsubscription, but Finnhub unsubscription sends no command unless `unsubscribeVerified` is explicitly enabled after verification. The adapter holds desired subscriptions across reconnects and restores them after a successful reconnect.

Finnhub trade entries must include a known mapped symbol, finite positive numeric price with paise precision, a positive safe Unix-millisecond timestamp, and finite non-negative volume. Invalid JSON, unsupported frame types, malformed trades, unknown symbols, future timestamps, and invalid prices are ignored. Price conversion uses the existing exact decimal-string-to-paise validation. A SHA-256 fingerprint of the documented trade fields is used for duplicate detection; the bounded ingestion dedupe set prevents repeat publication during its retention window. Provider timestamps, not receipt time, determine ordering and freshness.

## Connection lifecycle and application integration

`server/src/index.ts` creates the optional stream service after environment loading, publishes it and the internal event publisher through `app.locals`, and starts/stops it with the existing server lifecycle. `MARKET_DATA_STREAMING_ENABLED` must equal `true` to request startup; `FINNHUB_API_TOKEN` is read server-side only. The runtime currently supplies empty mappings and entitlements, so this configuration cannot open a provider connection even when the flag and token exist. Missing credentials, disabled streaming, unverified coverage, invalid configuration, and unavailable native WebSocket support are represented as safe status reasons. Secrets, WebSocket URLs, and provider error bodies are never logged.

The adapter uses the Node global `WebSocket` if available, or an injected factory in tests; no WebSocket package was added. It prevents duplicate connection loops, restores active subscriptions, uses a finite maximum of eight reconnect attempts with capped exponential backoff and jitter, and cancels retry timers on shutdown. No application-level heartbeat response is implemented because a Finnhub heartbeat contract was not established in the reviewed trade documentation; unknown or JSON ping frames do not become market events or receive an invented response. Socket open/error/close and provider error frames determine status. A provider-declared error stops the connection without retrying its raw message.

## Scope and limitations

- No real Finnhub connection or credentials were used. All WebSocket tests use mocked sockets.
- NSE/BSE streaming support and entitlement are unverified, so production startup remains fail-closed and no symbols are subscribed.
- No quote freshness, quote fields, REST routes, market-order logic, alerts, notifications, or financial data are mutated by stream ingestion.
- MongoDB remains the financial source of truth; this provider adapter does not persist market events or add a financial ledger. Task 10 later added optional durable event-job insertion in the streaming service before cache updates/publication when its worker is enabled.
- Task 6 consumes the normalized publisher and quote cache for authenticated watchlist presentation; it does not add another ingestion path, provider connection, or polling loop. Task 3 itself does not add Redis, multi-instance Socket.IO scaling, a background worker, or automatic price-alert evaluation; Task 10 later added the MongoDB-backed worker and conditional event evaluation.
- Task 4 provides best-effort authenticated Socket.IO delivery. The in-memory publisher is process-local and non-durable; missed notifications are recovered from their persistent HTTP API, not replayed from the publisher.

## Tests and verification

All protocol/lifecycle tests use injected mock WebSockets; no external provider connection is attempted. Final focused/full suite counts and verification command results are recorded in the task completion report.
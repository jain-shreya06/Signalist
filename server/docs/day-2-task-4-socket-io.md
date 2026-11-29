# Day 2, Task 4 — Authenticated Socket.IO Communication

## Architecture and lifecycle

Socket.IO is attached to the same `http.Server` returned by Express `app.listen` in `server/src/index.ts`; it does not create another HTTP listener. The reusable `createRealtimeSocketService` in `server/src/realtime/socket-io.service.ts` owns connection authentication, rooms, bounded subscriptions, event delivery, metrics, and cleanup. The existing streaming service remains responsible for provider connections and market-data processing.

Startup loads the existing root environment before configuring Better Auth and Socket.IO. Socket.IO initialization errors are logged with only an error class name and do not prevent the HTTP server from serving its existing routes. During shutdown, realtime subscriptions are released, Socket.IO closes its attached HTTP server, the market-data stream is stopped, and MongoDB is disconnected. If Socket.IO did not attach, the existing HTTP server is closed directly. Publisher listeners and per-socket session timers are removed during cleanup.

## Better Auth handshake and origins

The handshake reads the original HTTP request headers and calls the existing Better Auth `getAuth().api.getSession` with `fromNodeHeaders` and `disableRefresh: true`. It accepts only a verified, non-expired server session and stores the authenticated user ID in server-owned socket state. Client `auth` payloads and client-supplied user IDs are never used as identity. Missing/expired sessions are rejected with a safe `unauthorized` error; an unavailable auth/database path returns `auth_unavailable`. Session validity is rechecked before each subscription mutation and every 60 seconds; sockets are disconnected if the verified session is no longer valid. No cookie, token, or internal exception is sent to clients or logged.

`SOCKET_IO_ALLOWED_ORIGINS` is an optional comma-separated list of exact HTTP(S) origins. It is shared with Better Auth's trusted-origin list. By default, the server trusts the origin of `BETTER_AUTH_URL` and, outside production, `http://127.0.0.1:5173`. Wildcards and origin paths are rejected. Socket.IO enables credentials and checks the exact `Origin` on the handshake; the Vite development server proxies `/socket.io` and websocket upgrades to the existing API server. Production deployments must route `/socket.io` through the same frontend origin/reverse proxy used for the existing relative HTTP API calls. The browser uses its existing cookie session and does not copy session tokens into JavaScript storage.

## Rooms, input validation, and limits

After authentication, a socket joins only its server-derived `user:<user-id>` room. Private notifications are sent only to that room. Market data uses a separate `market-data:<exchange>:<canonical-symbol>` room. There are no client-controlled room-join events; subscription payloads must contain exactly a supported exchange and symbol, and the server revalidates canonical identity and the current Better Auth session.

The in-process limits are 30 new handshakes per remote address per minute (with a bounded 2,048-address tracker), 2,048 active sockets per process, 10 sockets per authenticated user, 24 subscription/unsubscription requests per socket per 10 seconds, 25 active instrument subscriptions per socket, 50 unique active instrument subscriptions per user, and the existing Task 3 streaming service's 50 unique provider subscriptions per process. Eight malformed/unsupported events disconnect a socket, and Socket.IO messages are limited to 32 KiB. These are process-local limits, not cross-instance rate controls. No Redis dependency or scaling adapter is used.

## Event contracts and Task 3 integration

Event names and versioned envelope types are centralized in `server/src/realtime/realtime-contracts.ts`, which is also imported by the frontend. Envelopes include an event ID, schema version, event time, and only the payload needed by the recipient. Raw provider messages, authentication data, full notification documents, and private account details are not emitted.

Task 4 extends Task 3's existing `InMemoryMarketDataEventPublisher` with realtime notification/read-state/alert-lifecycle/watchlist-change subscriber methods; there is one active in-process publication boundary. Socket.IO subscribes once and removes that listener during shutdown. Market events are defensively validated again and delivered only to active authorized socket IDs recorded for the exact exchange-aware instrument; market, notification, order, alert, and availability signals are volatile/best-effort to avoid buffering stale state. The gateway does not connect to Finnhub or IndianAPI and does not bypass Task 3 ordering, deduplication, validation, or cache writes.

## Market-data subscriptions, snapshots, and recovery

The frontend's shared `RealtimeProvider` exposes a reusable `subscribeMarketData` function; individual pages do not create their own socket. A server subscription is accepted only for an exchange-aware instrument present in the authenticated user's persisted watchlists and accepted by the existing Task 3 streaming service. Subscriptions are reference-counted across sockets/users, removed on explicit unsubscribe/disconnect/watchlist removal, and limited per socket and user. A valid cached event may be sent as an initial snapshot through the existing quote cache; source timestamps and the original `freshUntil` boundary are retained so fresh, stale, and absent snapshots remain distinct. The acknowledgement also distinguishes provider coverage that is explicitly unverified; no missing or stale observation is presented as current.

On reconnect, the frontend reissues only its previously requested subscriptions. The server sends a `realtime:sync-required` event on every connection, and consumers re-read their authoritative state through authenticated HTTP APIs. Watchlist mutations publish an owner-scoped change signal; the server reconciles current persisted membership, suppresses deliveries during reconciliation, releases removed subscriptions, then notifies the user's tabs. This is snapshot/resynchronization, not event replay. No polling loop is introduced.

The current runtime creates the Finnhub adapter with empty mappings and entitlements, and IndianAPI streaming is not established. Therefore a market-data subscription currently fails safely as unavailable or unsupported/unverified; Socket.IO connectivity does not indicate provider health or real-time market coverage. Task 6 binds subscriptions to persisted watchlist membership and updates the existing watchlist UI, but cannot provide live prices until a provider has verified NSE/BSE mappings, coverage, and observation semantics.

## Notifications, orders, and alerts

Persistent notifications remain in the existing MongoDB model and authenticated HTTP API. Newly created notification records register an in-memory after-commit callback through the existing `withMongoTransaction` boundary; the callback publishes only after `session.withTransaction` returns successfully. Existing/deduplicated notifications do not emit a duplicate created event. Notification read and mark-all-read events are published after their existing persistence operation, with unread count included only when it was safely calculated.

The socket event contains notification/resource IDs and event metadata only; the client refreshes notification content from the existing HTTP API. Persisted order lifecycle notifications produce owner-scoped order lifecycle events, and persisted `PRICE_ALERT_TRIGGERED` notifications produce owner-scoped trigger events. Successful owner-scoped alert create, update, enable, disable, and cancel writes emit a separate small lifecycle event after persistence; idempotent create replays and unchanged status transitions do not emit, and no alert-expiry transition exists. Socket.IO does not evaluate alerts, create notifications, execute orders, fill orders, or change financial records. The transaction callback registry and socket delivery are in-memory and best-effort: a process crash after commit can lose the immediate socket signal, but the committed notification remains available through HTTP and is recovered by connection resynchronization. There is no outbox or delivery acknowledgement guarantee.

Task 4 itself does not add background processing. Task 10 later added an independent MongoDB worker for conditional standalone order and price-alert evaluation; it does not depend on browser connections or Socket.IO, and persisted transactions remain authoritative. Bracket activation/OCO processing and lifecycle events without a persisted notification source remain unsupported.

## Frontend connection state

`RealtimeProvider` is mounted once inside the existing `AuthProvider`. It connects only for an authenticated session, uses `withCredentials`, creates no client-side session token, and disconnects on logout. Reconnection attempts are bounded (six attempts with capped delay and jitter); successful transport reconnection restores local subscriptions and asks notification consumers to resynchronize. Event listeners are installed once per connection and removed on cleanup.

The application header displays transport state (`connecting`, `connected`, `reconnecting`, `disconnected`, `authentication rejected`, or `unavailable`). This is explicitly not a market-data health indicator. Notification list/unread count and price-alert state continue to use their authenticated HTTP endpoints; socket signals prompt a refresh and do not become the persistence source.

## Observability and limitations

The server exposes process-local counters through `app.locals.realtimeSocketService.getStats()` for active connections, total connections/disconnections, authentication rejections, invalid events, active subscriptions, and delivery failures. No public health response was changed and no monitoring platform was added. Provider/ingestion state is a separate `market-data:availability` event sourced from Task 3; Socket.IO transport state never marks the provider healthy.

Task 4 itself adds no Redis adapter, multi-instance room coordination, durable queue, notification outbox, replay cursor, or guaranteed delivery. Task 10 later added a separate MongoDB-backed processing queue; it does not make Socket.IO delivery durable. All room/subscription tracking and counters are per-process. Existing notification HTTP APIs remain the recovery path. No IndianAPI request or credit was used, no `.env` value was changed, and no real provider streaming connection was opened.

## Testing status

Testing, builds, typechecks, lint, browser automation, and live provider requests were not run; they are explicitly deferred until final Signalist project-wide testing.
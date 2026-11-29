# Signalist

Signalist is an early-stage, paper-trading platform for Indian equities on NSE and BSE. It uses INR and whole-share quantities; it does not route orders to brokers or execute real-money trades.

## Active application

The current application is a React + Vite + TypeScript client in `client/` and an Express + TypeScript API in `server/`. The API uses Mongoose and MongoDB for persistence and Better Auth for email/password accounts and sessions. The Vite dev server proxies `/api` requests and `/socket.io` websocket traffic to the API server.

The active client currently provides:

- Account sign-up, sign-in, session-protected pages, account details, and sign-out.
- A virtual portfolio cash summary. New portfolios start with ₹10,00,000; initializing an existing portfolio does not credit the starting balance again.
- A user-scoped holdings view with whole-share quantities, reserved/available shares, and persisted aggregate cost basis. Current market values and total portfolio value remain unavailable until trusted quotes exist for all positions.
- NSE/BSE instrument selection with quote and historical-data views, including unavailable/error states.
- A market-order form using the existing authenticated BUY/SELL APIs, idempotency keys, exact whole-share quantities, quote provenance/freshness, and a non-guaranteed notional estimate. The server remains authoritative for execution eligibility.
- Authenticated limit, SELL stop-loss, and BUY-entry bracket order forms with integer-paise prices, reservations, cancellation, and expiry handling. Standalone LIMIT and SELL STOP_LOSS background evaluation is integrated conditionally through the persistent Task 10 worker. Bracket exits remain inactive; parent-fill activation, bracket OCO, and partial fills are unsupported.

The server also contains portfolio and market-data APIs, BUY/SELL execution services, order/trade history, price-alert evaluation, and persistent notifications. The Task 10 MongoDB queue supports durable normalized-event ingress, expiry recovery, conditional order evaluation, and price-alert evaluation when explicitly enabled. It is disabled by default; no browser, Socket.IO connection, Redis, broker, or exchange order route is required for queue processing. See the Day 2 documentation under `server/docs`.

## Market-data and trading limitations

- The active API selects IndianAPI server-side through `MARKET_DATA_PROVIDER` (default `indianapi`) and fails closed when credentials, explicit exchange mappings, complete quote fields, confirmed source-timestamp semantics, or required entitlement configuration are missing. The response evidence confirms exchange-specific current-price fields, but not a complete timestamped quote; no complete quote or real-time entitlement is claimed. See `server/docs/indianapi-provider.md`.
- The current Finnhub streaming composition has no configured NSE/BSE mappings or verified entitlement. Provider coverage, mapping completeness, timestamp semantics, and account-level data entitlement are unverified. The default exchange-session calendar is unavailable and denies automatic execution.
- The execution APIs require eligible, verified quote evidence and MongoDB transaction support. Transaction use is explicitly disabled by default and requires `MONGODB_TRANSACTIONS_ENABLED=true` plus a compatible database topology. Real transaction, rollback, and concurrency guarantees have not been verified against a local replica set.
- Authenticated Socket.IO transport is attached to the existing HTTP server and uses Better Auth session cookies, exact trusted origins, and owner-scoped rooms. The watchlist page subscribes only to persisted, exchange-aware instruments and displays validated cached/stream quotes with separate transport and freshness states. The current Finnhub runtime has no verified NSE/BSE mappings or entitlement, and IndianAPI streaming remains unverified, so live watchlist data is not claimed. Notifications remain persisted in MongoDB and realtime delivery is best-effort with HTTP resynchronization. See `server/docs/day-2-task-4-socket-io.md` and `server/docs/day-2-task-6-live-watchlist-updates.md`.
- The worker is disabled by default and requires transactions explicitly enabled. Persistent queue records survive backend restarts; dead-letter and uncertain financial outcomes are not blindly replayed. Recovered market-event jobs can resume bounded fanout, but the in-memory quote cache is not rebuilt from persisted events, so conditional fills after restart fail closed until a new current event is accepted. A read-only reconciliation scan identifies uncertain claims, held orders, reservation inconsistencies, and relevant dead-letter jobs but does not repair or replay them. Operator-assisted review remains necessary.
- Redis remains postponed. Bracket OCO/partial fills, automated valuation, and public dead-letter management are unsupported. Provider replay is not established, so upstream events that fail durable insertion may be lost. Persistent job retention/capacity management is not yet implemented.
- This project is not production-ready. Local tests and mocked provider/persistence tests do not establish live market-data access or real MongoDB transaction behavior.

## Prerequisites

- Node.js `^20.19.0` or `>=22.12.0` (required by the installed Vite version) and npm.
- A MongoDB instance reachable at the URI you configure. A local MongoDB service is suitable for development of authentication and portfolio views; transaction-dependent execution requires a transaction-capable topology.

## Local setup

From the repository root, install the workspace dependencies and copy the example environment file:

```powershell
npm install
Copy-Item .env.example .env
```

Edit the root `.env` with a local MongoDB URI, a long random `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL=http://127.0.0.1:4000`. The server loads this root `.env` file. `.env.example` contains placeholders only; do not commit real credentials. The app can start without a configured database, but authentication and portfolio persistence will remain unavailable until MongoDB connects.

IndianAPI configuration is backend-only. Set `INDIAN_API_KEY` in the root `.env`; `MARKET_DATA_PROVIDER=indianapi` selects the adapter. The example uses `https://stock.indianapi.in`; quote requests remain unavailable until exchange-specific mappings, complete provider-confirmed quote field paths, volume units, and source-timestamp semantics are configured. A timestamp-semantics attestation is required and defaults to `false`; it must never be used to approve a financial-statement date or server retrieval time. See `server/docs/indianapi-provider.md`; do not put the key in client/Vite variables.

`MONGODB_TRANSACTIONS_ENABLED` is `false` in the example and should remain so unless the database topology has been deliberately configured and verified to support transactions. Enabling it does not configure a market-data provider or verify transaction guarantees.

## Development

Run both workspaces from the repository root:

```powershell
npm run dev
```

This starts the client at [http://127.0.0.1:5173](http://127.0.0.1:5173) and the API at [http://127.0.0.1:4000](http://127.0.0.1:4000). The API health endpoint is `GET /api/health`; `GET /api/ready` reports whether MongoDB is connected.

The workspaces can also be started separately with `npm run dev:client` and `npm run dev:server`.

## Checks

Available root commands include:

```powershell
npm test
npm run typecheck
npm run lint
npm run build
npm run test:integration-guard
```

`npm run test:integration-guard` checks integration-test safety gates; it does not prove MongoDB transaction behavior. `npm run test:integration` is the database-backed integration suite and must only be run with the guarded, isolated local test replica-set setup described in `server/docs/task-11e-mongodb-integration.md`. Optional `test:live`, `test:finnhub`, `test:gemini`, `test:smtp`, and `test:inngest` scripts may contact external services; they are not required for normal local development.

## Legacy files

The root `app/`, `components/`, `hooks/`, `lib/`, `middleware/`, and root Next.js configuration are legacy code, not entry points used by the current root workspace scripts. `stock-app/` is a separate Next.js starter with its own package scripts. Their retention is under review; use `client/` and `server/` for the active application. The legacy Next.js Finnhub actions read `FINNHUB_API_KEY`, but that setting is not used by the active app's default provider and is intentionally absent from `.env.example`.



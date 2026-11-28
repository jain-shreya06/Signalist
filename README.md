# Signalist

Signalist is an early-stage, paper-trading platform for Indian equities on NSE and BSE. It uses INR and whole-share quantities; it does not route orders to brokers or execute real-money trades.

## Active application

The current application is a React + Vite + TypeScript client in `client/` and an Express + TypeScript API in `server/`. The API uses Mongoose and MongoDB for persistence and Better Auth for email/password accounts and sessions. The Vite dev server proxies `/api` requests to the API server.

The active client currently provides:

- Account sign-up, sign-in, session-protected pages, account details, and sign-out.
- A virtual portfolio cash summary. New portfolios start with ₹10,00,000; initializing an existing portfolio does not credit the starting balance again.
- NSE/BSE instrument selection with quote and historical-data views, including unavailable/error states.
- Authenticated limit, SELL stop-loss, and BUY-entry bracket order forms with integer-paise prices, idempotent submission, reservations, cancellation, and on-demand expiry handling. Bracket exits remain inactive; parent-fill activation, trigger evaluation, and OCO execution are not implemented. See `server/docs/day-2-task-7-limit-orders.md`, `server/docs/day-2-task-8-stop-loss-orders.md`, and `server/docs/day-2-task-9-bracket-orders.md`.

The server also contains portfolio and market-data APIs plus BUY/SELL market-execution services and order APIs. The client does **not** currently provide a market-order form, holdings view, or trade-history view. Limit and stop-loss orders are not automatically triggered or filled, and bracket children are not activated or executed; see the Day 2 order documentation under `server/docs`.

## Market-data and trading limitations

- The active API defaults to an unavailable market-data provider and fails closed with an unverified-entitlement result. A Finnhub adapter exists, but it is not wired as the default provider. Provider entitlement and real-time NSE/BSE coverage have not been verified; do not treat displayed unavailability as a working live feed.
- The execution APIs require eligible, verified quote evidence and MongoDB transaction support. Transaction use is explicitly disabled by default and requires `MONGODB_TRANSACTIONS_ENABLED=true` plus a compatible database topology. Real transaction, rollback, and concurrency guarantees have not been verified against a local replica set.
- Reconciliation is dry-run only. There is no cash ledger and no automatic financial repair or idempotency-claim recovery.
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



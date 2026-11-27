# Task 10I — Express API Integration

## Endpoints

- `POST /api/orders/buy` submits a validated MARKET BUY.
- `POST /api/orders/sell` submits a validated MARKET SELL.
- Both routes use the existing Better Auth session, the server-side `session.user.id`, and the corresponding Task 10D or 10E execution service. JSON parsing runs before the routes, then authentication middleware runs before each execution handler. The API routes are mounted once in `app.ts`.

## Request contract

The JSON body must contain exactly `exchange`, `symbol`, `side`, `orderType`, and `quantity`. The shared Task 10B validator normalizes identity fields, requires a supported NSE/BSE exchange, a positive whole-share safe-integer quantity, `MARKET`, and a side matching the endpoint. Unknown keys—including user/portfolio IDs, execution values, quote evidence, cash, position data, and order/trade state—are rejected. `Idempotency-Key` is mandatory and uses the existing 16–128 character ASCII allowlist; it is passed with the canonical request and authenticated identity to the existing persistent idempotency service.

## Responses and errors

Successful new fills return `201` with a safe order/trade summary, integer-paise execution values, INR, execution time, and updated cash/position summary. A completed retry returns `200` with the stored result reference and `replayed: true`; it does not expose persistence documents or re-run execution. A pending claim returns `202`, idempotency conflicts return `409`, request validation errors return `400`, and definitive business rejections return `422` (or `503` for unavailable provider/calendar/persistence prerequisites). Unknown commit outcomes return `503` with `status: "unknown"`; the API does not claim success or definite failure. Unexpected internal errors are mapped to generic safe JSON. JSON parse failures return `400`.

## Security and runtime limitations

No client user ID or portfolio ID is used; authenticated identity comes exclusively from Better Auth. Responses are `no-store` and exclude provider internals, raw database errors, credentials, and stack traces. The default app composes the existing execution services with the default fail-closed market-data provider and unavailable exchange calendar; transaction support also requires the Task 10H runtime gate. Real-time NSE/BSE entitlements, authoritative holiday/session data, MongoDB topology/transactions, deployed indexes, and cross-instance concurrency have not been verified. This integration does not add frontend flows, alter BUY/SELL business logic, or claim production readiness.
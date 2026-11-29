# Day 2, Task 8 — Stop-Loss Orders

## Scope and semantics

Signalist supports authenticated paper SELL stop-loss orders for syntactically valid NSE/BSE instrument identities. A stop price is a trigger threshold, not a guaranteed execution price. A standalone SELL stop-loss can now be conditionally evaluated by Task 10 from a durably accepted event; it is not operationally enabled unless verified provider, exchange-session, transaction, mapping, and worker prerequisites are satisfied. Bracket stop-loss children remain inactive and unsupported.

Orders use the shared `orders` collection, authenticated user's existing portfolio/positions, and existing idempotency service. Task 8 itself added no new ledger, broker integration, quote dependency, or worker; Task 10 later added conditional background processing using the existing architecture. A valid symbol syntax is not proof that the instrument is officially listed or eligible.

## Validation and API

The authenticated `POST /api/orders/stop-loss` endpoint requires an `Idempotency-Key` and JSON fields `exchange`, `symbol`, `side: "SELL"`, `orderType: "STOP_LOSS"`, positive whole-share `quantity`, and positive integer `stopPricePaise`. Optional `expiresAt` must be an exact future UTC ISO timestamp. Validation canonicalizes exchange and symbol using the existing NSE/BSE identity rules, rejects unknown fields and client-supplied owner IDs, and uses safe integer / `BigInt` notional arithmetic.

BUY stop-loss orders are rejected with `unsupported_stop_loss_side`: a stop price is not a maximum execution price for a market-style order, so its maximum financial exposure cannot safely be bounded. No cash reservation is made for stop-loss orders. Successful creation returns a `PENDING` order with `filledQuantity: 0`; the response states that trigger evaluation and execution are inactive.

The existing authenticated order APIs are shared:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/orders` | List the authenticated user's orders, including stop-loss orders. |
| `GET` | `/api/orders/:orderId` | Retrieve an owner-scoped order. |
| `DELETE` | `/api/orders/:orderId` | Cancel a pending limit or stop-loss order, or report its expiry. |

The response contains presentation fields only. Owner identity is derived from the Better Auth session; a client cannot choose an owner. A repeated stop-loss request with the same key and fingerprint replays the original result, while a different request under the same key conflicts. Concurrent requests cannot reserve twice. Uncertain transaction outcomes fail closed and are never automatically retried.

## Reservations and lifecycle

- SELL creation reserves only the requested shares from the existing position for the authenticated user and exact exchange/symbol identity. Existing `reservedQuantity` is subtracted from the position quantity; insufficient or already-reserved shares reject the request without creating an order or retaining a reservation.
- The order, share reservation, and idempotency completion share the existing MongoDB transaction. Reservation updates are conditional; cancellation or expiry performs a conditional `PENDING` terminal transition and releases shares in that same transaction. Repeated stop-loss cancellation reports its existing terminal result without releasing again.
- Stop-loss orders may expire when listed, retrieved, cancelled, or before another eligible reservation check. Expiry is conditional and transactional; a persisted Task 10 expiry job can also process it when the worker is enabled.
- Creation never sets a triggered or filled state. A standalone SELL stop-loss fill is recorded only after the actual conditional execution and its authoritative transaction commit; no price or fill is fabricated. A terminal job failure holds the pending order in `RECONCILIATION_REQUIRED` without releasing its reserved shares.

## Frontend

The shared orders page retains limit-order creation and management and adds a SELL stop-loss option. It accepts exchange, symbol, whole-share quantity, INR stop price (converted exactly to paise), and optional expiry; it displays the stored stop price back in INR. Pending stop-loss orders can be cancelled, and terminal orders have no management action. The page and Task 10 documentation disclose that automatic processing depends on currently unverified provider, calendar, transaction, and worker prerequisites; it does not show invented quotes or fills.

## Verification and limitations

Focused tests cover validation and paise overflow, model constraints, SELL reservation and competing reservations, cancellation/expiry release and concurrency, idempotency replay/conflict, route authentication/ownership, response semantics, and frontend input/API/display behavior. These use injected in-memory dependencies and do not verify real MongoDB transaction behavior. No live market-data provider or database-backed integration suite is used for stop-loss tests.

Verification results:

- `node --import tsx --test tests/limit-order-service.test.ts`: 24 passed, 0 failed.
- `npm test`: 562 passed, 0 failed, 0 skipped.
- `npm run test:integration-guard`: 35 passed, 0 failed.
- `npm run typecheck`, `npm run lint`, and `npm run build`: all exited successfully.
- `git diff --check`: exited successfully with no whitespace errors; Git reported LF-to-CRLF conversion notices for working-copy files. The client build emitted Node.js `DEP0205` (`module.register()` deprecation) but completed successfully.

No database-backed integration test or live market-data provider was used. These results do not verify real MongoDB transaction behavior or establish production readiness.
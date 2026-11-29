# Day 2, Task 7 — Limit Orders

## Scope and semantics

Signalist persists authenticated paper BUY and SELL limit orders for NSE/BSE equities. A BUY limit price is the maximum acceptable purchase price; a SELL limit price is the minimum acceptable sale price. Reaching the limit price does **not** guarantee a fill. The original Task 7 path did not evaluate events; Task 10 now has conditional background evaluation for standalone orders when durable events, verified quote evidence, an eligible exchange session, transactions, and the worker are all available. Those prerequisites are not currently established operationally.

The order continues to use the existing `orders` collection and per-user portfolio. There is no `portfolioId` in the current Day 1 model because the portfolio is uniquely owned by `userId`. No separate ledger or fee model is added.

## Data model and lifecycle

Limit orders use the existing `Order` document with:

- Authenticated `userId`, normalized `exchange` and `symbol`, `side`, `orderType: LIMIT`, whole-share `quantity`, `limitPricePaise`, `filledQuantity: 0`, `status`, and existing idempotency-record reference.
- Mongoose timestamps (`createdAt`, `updatedAt`), optional UTC `expiresAt`, and terminal `cancelledAt` / `expiredAt` timestamps.
- Orders start `PENDING`. Task 7 only transitions an open, unfilled limit order to `CANCELLED` or `EXPIRED`; it does not mark orders partially filled or filled and creates no execution records.
- Open orders can be cancelled once. Repeated or terminal-state cancellation returns a conflict and cannot release the reservation again.

## Validation

The API rejects unknown/missing request fields, client owner IDs, unsupported exchanges, malformed symbols, non-BUY/SELL sides, non-LIMIT types, zero/negative/fractional/unsafe share quantities, and non-positive/non-safe integer paise prices. The order notional is computed with `BigInt` and must fit a safe integer. Expiry is optional; when supplied it must be an exact UTC ISO timestamp in the future. API and domain validation are authoritative; the form's checks are only convenience.

Canonical instrument handling follows the existing NSE/BSE exchange + normalized symbol contract. The repository has no authoritative exchange instrument catalogue available to this feature, so a syntactically valid symbol is not proof that the instrument is currently listed or tradeable; no live provider is queried to imply availability.

## Reservations and transaction safety

- BUY: reserve `quantity × limitPricePaise` from existing `availableCashPaise` into existing `reservedCashPaise`; no fees are included because Day 1 has no fee calculation.
- SELL: increment `Position.reservedQuantity` for the authenticated user and exact exchange/symbol identity. Existing position documents without that field are treated as zero reserved shares. Market SELL availability now excludes reserved shares.
- Reservation, order creation, and idempotency completion share the existing MongoDB transaction boundary. Insufficient cash/shares are persisted as an idempotent rejection without creating an order.
- Cancellation/expiry transition and reservation release share one transaction. Any uncertain reservation/release or persistence result aborts; the reservation is not released outside the transaction.
- The existing idempotency collection and unique user/key index are reused. The fingerprint includes the canonical limit request and optional expiry. A completed retry returns the original order; an in-progress request remains in progress. Task 7 never automatically replays an uncertain financial write.
- An unknown transaction commit is returned as an unknown outcome. Repeating the same key safely discovers a committed result or remains in progress if the outcome was not confirmed.

## API

All endpoints require the Better Auth session; owner identity is derived from that session and every query is scoped to it. Responses expose only order presentation fields, not ownership, idempotency, provider, or execution provenance.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/orders/limit` | Create a limit order; requires `Idempotency-Key`. |
| `GET` | `/api/orders` | List the authenticated user's market and limit orders. |
| `GET` | `/api/orders/:orderId` | Retrieve an owner-scoped order; another owner's order is indistinguishable from missing. |
| `DELETE` | `/api/orders/:orderId` | Cancel an eligible open limit order. |

Create JSON uses `exchange`, `symbol`, `side`, `orderType: "LIMIT"`, `quantity`, and integer `limitPricePaise`; expiry may be provided as `expiresAt`. The UI accepts manual INR prices and converts them to paise without floating-point arithmetic. It does not require or fabricate a quote.

## Expiry and limitations

Expiry is represented on the order and handled transactionally when an expired order is listed or retrieved, when cancellation is requested, before limit-order cash/share reservation checks, and before market BUY/SELL available-cash or available-share checks. An expiry job is also persisted and recovered by the Task 10 worker when enabled. Both paths use conditional state transitions and authoritative reservation services; repeated expiry cannot release a reservation twice. If a conditional job exhausts its processing attempts, the pending order is held as `RECONCILIATION_REQUIRED`, retains its reservation, and is reported for server-side review rather than silently left executable.

The client also includes a separate market-order form. See Task 10 documentation for worker status and conditional execution limitations; a UI quote is not execution approval.

Reservation arithmetic and ownership behavior are unit-tested with in-memory dependencies. A real MongoDB transaction/replica-set integration was not run; this feature must fail closed if transactions are unavailable. The frontend is covered through its parsing/API contract tests; no browser automation environment is configured. No claim of production readiness is made.

## Verification

Final verification: `npm test` passed all 527 tests; `npm run test:integration-guard` passed all 35 safety tests; `npm run typecheck`, `npm run lint`, and `npm run build` all exited successfully. The production client build emitted Node's `DEP0205` `module.register()` deprecation warning. `git diff --check` passed with Git line-ending conversion notices only.

Focused limit-order, portfolio-reservation, and position-reservation tests passed. These tests use injected in-memory dependencies; no real MongoDB transaction/replica-set integration, production database, or live market provider was used.

Remediation verification: the focused order/idempotency/market-execution suites passed 130 tests, the full `npm test` suite passed 550 tests, the integration guard passed 35 tests, typecheck, lint, build, and `git diff --check` all passed. The client build emitted Node's `DEP0205` `module.register()` deprecation warning. No MongoDB transaction semantics were verified against a real replica set.

# Day 2, Task 13 — Order and Trade History

## Recovery audit

The implementation was not restarted. Before the continuation, the repository already contained the order-history and trade-history routes, database persistence, query validation, Order and Trade models, fill lifecycle writes, and tests for ownership, transactions, and idempotency. The missing pieces were the customer-facing history views, dedicated route/persistence/client coverage for the history API, and this Task 13 document. A TypeScript contract omission on `LimitOrderService.refreshExpiredOrders` also prevented the server typecheck; the already-existing method implementation was preserved and its type declaration corrected.

| Area | State before continuation | Finding |
| --- | --- | --- |
| Order history persistence and retrieval | COMPLETE | Owner-scoped reads from `orders`, including lifecycle timestamps and bracket metadata. |
| Actual trade persistence | COMPLETE | Full MARKET fills write a Trade record with the financial mutation in the same transaction. |
| Orders/executions separation | COMPLETE | Orders are not converted into trades by status; executions are read from `trades`. |
| Authenticated endpoints | COMPLETE | History handlers require a Better Auth session. |
| User ownership isolation | COMPLETE | The authenticated session supplies `userId` for all list and individual-record queries. |
| Filtering and pagination | COMPLETE | Validated query filters, database filtering/counting, bounded pages, and stable sorting were present. |
| Database indexes | PARTIAL | Required indexes are declared and `createIndexes()` is called; deployed MongoDB index state was not verified. |
| Financial transaction consistency | COMPLETE | Order transition, Trade insert, portfolio/position mutation, and idempotency finalization use the existing transaction session; replica-set behavior is not verified here. |
| Idempotency and duplicate prevention | COMPLETE | Existing idempotency flow and unique `(orderId, fillSequence)` index prevent repeated full fills. |
| Frontend order history | MISSING | No order-history view existed. |
| Frontend executed-trades history | MISSING | No persisted-executions view existed. |
| Tasks 5/7/8/9 compatibility | COMPLETE | Existing watchlists, limit, stop-loss, and bracket implementations remain the source of truth. |
| Automated tests | PARTIAL | Lifecycle/query coverage existed; dedicated history route, database-query, and client tests were missing. |
| Task 13 documentation | MISSING | This document did not exist. |

## Authoritative data and semantics

- `orders` is the authoritative record of submitted requests and lifecycle state. `trades` is the authoritative record of persisted executions. No second ledger is introduced.
- A Trade is created only during a successful full MARKET fill. It is not created when an order is submitted, and `Order.status === "FILLED"` alone is not used to derive executions.
- The existing Trade document stores the unique execution `_id`, authenticated `userId`, parent `orderId`, `fillSequence`, NSE/BSE exchange, symbol, BUY/SELL side, whole-share quantity, integer-paise execution price and gross value, INR currency, quote provenance, and execution timestamp. Fees, taxes, and P&L are not calculated or persisted.
- The paper MARKET fill uses verified realtime quote evidence and records the actual persisted fill data; Signalist does not route orders to an exchange or broker. No historical/fabricated fills are backfilled.
- The existing full-fill path currently handles full MARKET fills. `PARTIALLY_FILLED` exists in shared status/domain rules but no partial-fill execution workflow is enabled. No partial-fill, automatic stop-loss, bracket-child activation, or operational OCO behavior is added by Task 13.

## APIs, filters, and security

All endpoints are authenticated with Better Auth; the owner is taken only from the verified session. Client owner IDs are not accepted as filters. Individual-record queries include both record ID and authenticated `userId`, returning not-found for foreign records. Responses use `Cache-Control: no-store` and safe error codes.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/history/orders` | Paginated order lifecycle history. |
| `GET` | `/api/history/orders/:orderId` | Retrieve one owner-scoped order record. |
| `GET` | `/api/history/trades` | Paginated persisted execution history. |
| `GET` | `/api/history/trades/:tradeId` | Retrieve one owner-scoped execution. |

List filters are `exchange` (`NSE`/`BSE`), `symbol`, `side` (`BUY`/`SELL`), and inclusive UTC calendar-date `from`/`to`. Order history additionally accepts `orderType` (`MARKET`, `LIMIT`, `STOP_LOSS`) and the stored order `status` values (`PENDING`, `PARTIALLY_FILLED`, `FILLED`, `CANCELLED`, `REJECTED`, `EXPIRED`, `RECONCILIATION_REQUIRED`). A reconciliation-required order is held for server-side review and retains its reservation; it is not executable or equivalent to a known rejection. Trade history rejects order-only filters. Dates must be valid `YYYY-MM-DD` dates with `from <= to`.

`page` defaults to 1; `pageSize` defaults to 20 and is capped at 100. Invalid values, unsupported filters, and offsets greater than 1,000,000 are rejected. MongoDB applies filters, counts and pagination; order results sort by `createdAt` descending then `_id` descending, and trades by `executedAt` descending then `_id` descending.

## Indexes and consistency safeguards

Existing model indexes are retained. History reads rely on the declared user/date indexes and user/instrument/date indexes, with `_id` as the stable secondary sort key. Order indexes also cover user/status/creation time. Trades have the unique `uniq_trades_order_fillSequence` index on `(orderId, fillSequence)` and history indexes on user/execution time and user/instrument/execution time. History preparation calls the existing order/trade `createIndexes()` functions; this does not drop or reconcile indexes. Actual deployment/index creation was not checked against a live MongoDB instance.

BUY/SELL orchestration, the conditional order transition, Trade insertion, cash/position mutation, and idempotency finalization share the existing MongoDB transaction. Known aborts roll back; uncertain commit outcomes fail closed and are not represented as a confirmed execution. These guarantees are covered with injected transaction tests, not a real replica set in this continuation.

## Frontend

The protected `/app/history` page provides separate **Order history** and **Executed trades** tabs. It supports exchange, symbol, side, and date filters for both; order type and status filters are limited to orders. Both views provide pagination, refresh/retry, loading, empty, and error states. Order rows show request identity, applicable limit/trigger price, quantity/fill/remaining values, lifecycle timestamps, and bracket relationships. Market orders show price as not applicable. Trade rows show only persisted execution IDs, order IDs, identity, side, quantity, actual price, gross value, and execution timestamp. INR amounts are formatted from integer paise. Fees, taxes, and P&L are not displayed.

The existing `/app/orders` and `/app/watchlists` interfaces are preserved. The orders page now includes market-order submission using existing BUY/SELL endpoints and idempotency keys; it requires a fresh real-time quote in the UI and still relies on authoritative server-side quote/session/transaction validation. The portfolio page now lists user-scoped holdings, whole-share and reserved-share quantities, and aggregate persisted cost basis. Per-position market value and total portfolio value remain explicitly unavailable until trusted quotes can be established; the client does not calculate unrealized P&L. Expiry has both the existing request-driven path and the conditional Task 10 persistent worker path.

## Tests and verification

Automated coverage includes history query validation, authenticated route access, session ownership and foreign-ID isolation, forged owner rejection, filter propagation, database-level scoping/sorting/pagination, client response validation, actual full-fill persistence, duplicate prevention, rollback and uncertain commit behavior, and existing watchlist/limit/stop-loss/bracket regressions.

Verification performed for this continuation:

- Focused history, model, order lifecycle, BUY, and SELL tests: 110 passed, 0 failed.
- Full `npm test`: 596 passed, 0 failed.
- `npm run test:integration-guard`: 35 passed, 0 failed.
- `npm run typecheck`: passed after the `LimitOrderService` type declaration fix.
- `npm run lint`: passed.
- `npm run build`: client Vite build and server TypeScript build passed; Node emitted a non-blocking `module.register()` deprecation warning.
- `git diff --check`: passed; Git reported only LF-to-CRLF working-copy warnings.

The integration guard is not a MongoDB transaction test. No production database or live market provider is used. Replica-set transaction behavior and deployed index creation remain unverified; this documentation does not claim production readiness.

The verification results above are historical. No tests, builds, typechecks, lint, or runtime verification were run for the current remediation; project-wide testing remains deferred.
# Task 10F — Portfolio & Position Persistence

This phase adds reusable session-aware persistence operations. It does not expose a route or run BUY/SELL orchestration.

## Portfolio contract

- One Portfolio per authenticated `userId`, protected by unique index `uniq_portfolios_userId`. The existing initialization service remains the only starting-balance path and continues to use insert-only initialization: `availableCashPaise = 100,000,000` (₹10,00,000), `reservedCashPaise = 0`, `currency = INR`. Reinitializing an existing Portfolio does not credit cash or reset balances.
- `availableCashPaise` is spendable virtual INR cash in integer paise. `reservedCashPaise` remains the existing non-negative paise field; no reservation policy or reserve/release operation is introduced here. No other monetary fields are added.
- `portfolioPersistence` has no create or arbitrary-ID mutation method. Reads, debit and credit take the authenticated user ID and the same active `ClientSession` used by the caller's transaction.
- Debit is one conditional `$inc` filtered by user and sufficient current balance. Credit is one user-scoped conditional `$inc` with an upper bound that prevents unsafe-integer overflow. Both also require the stored cash amount to be numeric, integral, and inside the safe non-negative range. A zero match is a safe no-change outcome, not a successful cash mutation.

## Position contract

- Canonical identity is `(userId, exchange, symbol)` and the existing unique index `uniq_positions_user_exchange_symbol` keeps NSE and BSE positions separate.
- Quantity remains a positive whole-share safe integer. `costBasisPaise` remains the existing non-negative integer-paise total acquisition basis; the service reuses `calculateBuyCostBasis` and `calculateSellCostBasis` with their BigInt intermediates.
- Purchase persistence reads the scoped position inside the transaction, calculates the new aggregate and uses compare-and-set on the observed quantity and cost basis. A missing position is inserted under the unique identity index; duplicate-key races return a conflict and never replace the winner's state.
- Sale persistence first validates owner and available quantity, then conditionally updates or deletes against the exact observed quantity/cost-basis state and a sufficient-quantity predicate. A failed compare-and-set is reported as a concurrency conflict; callers must not continue a financial operation as though it succeeded.
- `positionPersistence` exposes no user-selectable document ID and every operation requires an active `ClientSession`. The transaction owner must call `prepare()` before opening `withMongoTransaction`; index creation must not occur inside a transaction callback.

## Transaction and concurrency boundary

These services reuse the Task 10H transaction boundary rather than creating nested transactions. The future 10D/10E caller must call portfolio and position operations with the exact same session used for idempotency, Order and Trade; every failed participating write must abort the encompassing transaction. `prepare()` explicitly creates only the declared indexes and fails before transaction work when index creation fails.

The cash guard and position compare-and-set filters are database-side conditional updates, but this repository has not exercised them against a multi-client MongoDB deployment. Mocks test their contract and deterministic outcomes only; actual conflict handling, transaction retries, replica-set/sharded topology, and deployed index state require a non-production replica-set or sharded integration environment. The default 10H transaction feature gate remains fail-closed when support is not established.

## Index state

| Index | Declared | Explicit ensure path | Deployed state |
| --- | --- | --- | --- |
| Portfolio unique `userId` | Yes | Portfolio initialization and `portfolioPersistence.prepare()` | Not inspected |
| Position unique `(userId, exchange, symbol)` | Yes | `positionPersistence.prepare()` | Not inspected |
| Trade unique `(orderId, fillSequence)` | Yes | `orderLifecycle` prepares Trade indexes before lifecycle work | Not inspected |
| Idempotency unique `(userId, idempotencyKey)` | Yes | Existing Task 10H claim preparation; `orderLifecycle` also ensures before writes | Not inspected |
| Order history `(userId, createdAt)` and `(userId, status, createdAt)` | Yes | `orderLifecycle` creates declared Order indexes before writes | Not inspected |
| Order unique sparse `idempotencyRecordId` association | Yes | `orderLifecycle` creates declared Order indexes before writes | Not inspected |

No live database was contacted. Index declarations/ensure paths are not evidence that corresponding indexes are already deployed; existing data conflicts can make non-destructive index creation fail closed and require operator review.
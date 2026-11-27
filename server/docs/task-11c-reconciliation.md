# Task 11C reconciliation foundation

`runTradingReconciliation()` in `src/services/reconciliation.service.ts` is a dry-run scanner. It reads all Portfolio, Order, Trade, Position, and idempotency records with `find().lean()` queries, returns structured findings, and never opens a database connection, starts a transaction, writes records, calls market data, or attempts recovery. Callers must establish a non-production database connection before invoking it. Tests inject in-memory readers and do not connect to MongoDB.

Each finding has a stable code, severity, category, entity type and IDs, optional owner ID, detection timestamp, minimized evidence, an assessment (`detected`, `inconclusive`, or `unreconcilable`), a conclusive-comparison flag, and a manual-review recommendation. Findings are sorted by code and entity IDs for deterministic reporting. No finding is persisted.

## Checks

- Order–Trade: missing filled-order Trades, orphan Trades, unexpected fill counts/sequences, duplicate fill sequences, owner/instrument/side/quantity/price mismatches, and fill/status mismatches. Task 10 currently records one full fill at sequence `1` in the same transaction as the Order transition.
- Position: invalid or duplicate normalized identity, invalid quantity, non-zero Trade net with no Position, and Position quantity comparison against valid BUY/SELL Trades from the Position's `createdAt` baseline. Missing/invalid timestamps or unreliable Order–Trade evidence produce an unreconcilable comparison. Cost basis is intentionally not reconciled.
- Portfolio cash: comparison uses the documented opening balance (`STARTING_CASH_PAISE`) plus/minus validated Trade gross values only when `createdAt`, `lastResetAt`, and all Order–Trade history establish a usable baseline. Otherwise the result is `PORTFOLIO_CASH_UNRECONCILABLE`; no cash ledger is inferred or created.
- Idempotency: checks claim-to-Order association, owner/state/result-reference consistency, duplicate associations, and potentially finalized execution evidence attached to an in-progress claim. A rejected claim without an Order is allowed. In-progress claims and uncertain commit outcomes are never changed.
- Owner checks validate owner identifier shape and compare owners across associated records. The project has no application-owned query interface for Better Auth's user collection, so account existence is not inferred from undocumented adapter collection details. Missing Portfolios alone do not prove an owner is unavailable.

Finding-code identifiers are exported as `RECONCILIATION_FINDING_CODES`. The service is read-only and intentionally contains no API route, persistence of findings, repair, deletion, merge, or idempotency recovery behavior.

## Consistency limitation

The scanner issues independent collection reads in parallel without a snapshot session. `consistency.atomicSnapshot` is therefore always `false`, and the report labels the scan `potentially_non_atomic`; a trading commit between reads may cause transient cross-record findings. Cross-record comparisons are not marked conclusive, and operators should treat such findings as review evidence rather than proof of a stable database snapshot. No transaction-heavy snapshot mechanism is introduced in this phase.
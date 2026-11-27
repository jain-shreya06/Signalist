# Task 11F — Transaction and Concurrency Integration Tests

## Running the suite

Follow the isolated local replica-set setup and URI validation steps in `task-11e-mongodb-integration.md`, then run:

```powershell
npm run test:db
npm run test:integration
```

The explicit runner validates the loopback-only `signalist_test` URI, checks the single-node replica-set topology, verifies the integration manifest and file hashes, and runs its approved tests serially. The trading suite enables `MONGODB_TRANSACTIONS_ENABLED` only within the integration test process; it does not change application configuration or production behavior.

## Scenarios covered

`tests/integration/trading-transactions.integration.test.ts` uses the real BUY/SELL execution factories, transaction boundary, persistence services, models, and database indexes. It supplies deterministic local quote fixtures and synthetic, internally validated session evidence; it does not call market-data providers or an external calendar.

- Committed BUY, partial SELL, and full exit persistence, including cash, order/trade linkage, position quantity/cost basis, idempotency completion, and scoped session identity.
- Sequential and concurrent same-key idempotency, fingerprint conflicts, definitive insufficient-cash rejection, and same-key isolation across users.
- Competing affordable BUYs, same-position BUY updates/creation, concurrent different-instrument BUYs, competing SELLs, and BUY/SELL contention on one position.
- Cross-user portfolio/position isolation and transaction aborts injected after lifecycle writes have started.
- A test-only post-commit lost-response simulation verifies that the returned unknown outcome is not automatically replayed or released; a later request observes the persisted completed claim.

Each scenario uses run-specific owner IDs. Cleanup deletes only those owners' idempotency, trade, order, position, and portfolio records, and only after the guarded integration connection succeeds.

## Boundaries and limitations

- The calendar fixture exercises the existing eligibility validation with controlled evidence; it does not certify the live exchange calendar or provider entitlement.
- The injected unknown-outcome case is not a real MongoDB `UnknownTransactionCommitResult` response: MongoDB commits successfully, then a test adapter reports a lost response. It validates no automatic re-execution and replay from the persisted completed state, not server-side ambiguity resolution.
- A deterministic network fault that forces MongoDB's transient transaction callback retry or an uncertain commit response is not induced. The contention tests use real concurrent transactions and validate final persisted invariants, but they do not claim coverage of every driver retry path.
- The suite requires a local, isolated, transaction-ready replica set. If that prerequisite is unavailable, the manifest-approved tests remain unexecuted; do not bypass the runner or point them at a shared database.

No transaction architecture, production execution behavior, recovery workflow, or financial data model is changed by this task.
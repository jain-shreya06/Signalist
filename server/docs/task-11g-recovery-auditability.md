# Task 11G — Recovery and Auditability (Constrained Scope)

## Scope and guarantees

Task 11G adds read-only claim metadata inspection and documents manual investigation. It does not repair records, retry executions, release claims, change trading behavior, or add an API/CLI. The inspection helper is server-internal and is not an authorization boundary; it must only be invoked by an authorized operator or trusted backend code after independently verifying access to the relevant user.

Task 11F's real MongoDB transaction, rollback, and concurrency scenarios have not been run against a replica set. The architecture described below reflects application code and fixture tests; it is not evidence that MongoDB transaction guarantees have been verified.

## Existing recovery architecture and lifecycle

An idempotency identity is the pair `(userId, idempotencyKey)`, protected by a unique index. A canonical request fingerprint binds the authenticated user and market-order fields. The application stores no raw request body in the claim. Claim creation happens before eligibility checks and before the trading transaction.

The persisted states mean:

- `in_progress`: the key has been claimed and is blocked from another execution. It may still be active, may have stopped before the financial transaction, may follow a confirmed transaction abort, or may represent an uncertain transaction result. Its age does not reveal which case applies. There is no lease, automatic expiry, takeover, or recovery.
- `completed`: the application finalized the claim with a result/order reference. The BUY/SELL orchestration intends to persist the claim with the Order, Trade, and financial changes in its transaction. Correlate all records; do not treat the state alone as proof of MongoDB atomicity until Task 11F is run against a real replica set.
- `rejected`: the application finalized a rejection with a safe rejection code. Pre-transaction definitive rejections may legitimately have no Order; transaction-coordinated rejections can have a rejected Order. An absent Order alone is not an inconsistency.

`createdAt` records claim creation, `updatedAt` is maintained by Mongoose timestamps, and `finalizedAt` is set when the claim is finalized. These timestamps are evidence of record lifecycle, not proof of when a transaction began or whether it committed. Older/malformed records may lack valid timestamps.

The transaction boundary distinguishes `transaction_aborted` from `transaction_commit_failed` and `transaction_commit_unknown`. The order route reports the latter two as an unknown execution outcome. The unknown result is not persisted as a separate claim state: the claim may be `completed` if the transaction committed, or remain `in_progress` if it did not. A subsequent same-key request does not take over an `in_progress` claim; it returns `in_progress`. The caller must not interpret a timeout or transport failure as a definitive rejection.

## Available investigation evidence

- The read-only `orderIdempotencyService.inspect(userId, idempotencyKey)` lookup filters by both owner and key. It returns the record ID, owner ID, request fingerprint, lifecycle status, safe result/rejection reference, and available lifecycle timestamps. It deliberately omits the raw key and has no write/index-initialization path. It returns `not_found`, `invalid_identity`, or a sanitized `persistence_failure` when appropriate.
- An Order links to a claim using `idempotencyRecordId`; Orders preserve the requested instrument, side, quantity, status, and rejection/execution metadata. A `completed` claim's `resultReference` identifies its expected Order.
- Trades link to Orders using `orderId` and preserve owner, fill sequence, instrument, side, quantity, execution value, and execution timestamps.
- Portfolio and Position records show current values, not a complete historical cash/position event ledger. The cash ledger remains deferred.
- `runTradingReconciliation` is read-only and dry-run only. It reports per-owner findings and marks its multi-collection scan as potentially non-atomic. It can return findings for multiple users; only authorized personnel may run/review it, and any case notes or extracts must be restricted to the affected owner. Findings do not repair records.
- There is no structured per-request execution log or public claim-inspection endpoint. Execution and transaction errors expose bounded result codes, not raw database errors, credentials, connection strings, or authentication tokens.

The stored fingerprint is a SHA-256 digest, not a safe substitute for access control. Because canonical order inputs have a limited domain, do not publish fingerprints in logs, tickets, or general-purpose diagnostics. Use them only in an authorized investigation to compare the claim with a known request.

## Manual investigation procedure (read-only)

1. Open an incident using the application's approved support process. Verify the affected authenticated user through authorized account records; do not infer identity from a client-supplied identifier alone. Restrict access to the incident and do not place raw idempotency keys, credentials, tokens, or full financial records in ordinary logs or tickets.
2. With authorized server-side access, call `orderIdempotencyService.inspect` using the verified user ID and the affected request key. This call is read-only and owner-and-key scoped. If it returns `not_found`, verify the user/key and data source; absence is not proof that no request reached the service. Treat invalid identity or persistence failure as an investigation blocker, not as evidence of rejection.
3. Compare the returned fingerprint with a fingerprint recomputed from the known canonical request using `createMarketOrderRequestFingerprint` and the verified user ID. If the original request is unavailable, or the fingerprints do not match, stop and escalate as inconclusive. Do not copy the raw request or fingerprint into general logs.
4. Read Orders for that owner and claim `recordId` (`idempotencyRecordId`). Compare owner, instrument, side, quantity, state, rejection/execution metadata, timestamps, and any result reference. A rejected claim without an Order can be valid for a pre-transaction rejection.
5. Read Trades only for the same owner and the associated Order IDs. Check that the Order/Trade relationship, fill sequence, side, instrument, quantity, and execution evidence agree. Then inspect that owner's current Portfolio and Position records. These are current snapshots and cannot, by themselves, establish the full historical cash movement.
6. If relevant, run the existing dry-run reconciliation on an already-authorized environment. The scan is non-atomic and may see concurrent changes. Consider only findings belonging to the affected owner; do not treat a finding as authorization to change data.
7. Classify conservatively:
   - `completed` only when the persisted completed claim and associated records agree; record that real MongoDB atomicity remains unverified.
   - `definitively rejected` only when a persisted `rejected` state and its rejection evidence agree. Do not require an Order for the pre-transaction rejection case.
   - `still in progress` only as the persisted state. A fresh timestamp may be consistent with current work, but the record does not prove an execution stage.
   - `uncertain` when the caller received an unknown/unconfirmed commit result, records conflict, a claim is stale without sufficient evidence, or the scan is inconclusive. A database view of `in_progress` does not prove whether the transaction started; a `completed` claim must still be correlated with related records.
8. Escalate unresolved cases to the designated authorized reviewer with the minimum necessary evidence. If evidence is insufficient, leave the outcome unresolved. Do not update, delete, release, expire, reclaim, replay, transfer, or otherwise resolve the claim, and do not modify Orders, Trades, Portfolio, or Positions.

Use a read-only database role for direct record inspection. The application inspection helper itself is not a public interface and does not provide authorization; do not add it to a route without a separate security review and explicit user/role authorization.

## Security limitations and deferred capabilities

- User scoping is enforced in the claim lookup with both `userId` and `idempotencyKey`; related-record investigation must retain the same owner predicate. The global reconciliation scanner is an internal privileged tool, not a per-user endpoint.
- The fingerprint, internal record/order references, owner identifier, and reconciliation evidence can be sensitive. Minimize copies, restrict access, and never log raw idempotency keys, authentication tokens, secrets, connection strings, or unnecessary personal data.
- There is no automated recovery, claim expiry/lease, claim-release endpoint, financial repair, cash ledger, event history, or public audit API. No legal retention period or regulatory-compliance claim is established by this task.
- Definitive transaction-abort and uncertain-commit semantics remain subject to real MongoDB verification. Task 11F integration tests are written but must be run only through the guarded Task 11E runner against an explicitly validated isolated local replica set; they were not run as part of Task 11G. Do not infer rollback, atomicity, or concurrency guarantees from unit/fixture tests.
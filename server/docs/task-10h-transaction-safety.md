# Task 10H transaction safety and idempotency

This phase provides persistence and transaction primitives only. It adds no order submission route and performs no order, trade, portfolio, or position mutation.

## Idempotency contract

- The eventual submission API should require the `Idempotency-Key` request header. Keys are 16–128 ASCII characters from `[A-Za-z0-9._~-]`; whitespace is rejected rather than trimmed.
- The server must derive `userId` from the authenticated Better Auth session. The key is scoped by `(userId, idempotencyKey)` and is never authorization proof.
- The request fingerprint is SHA-256 over deterministic JSON with a versioned, fixed field order: authenticated `userId`, canonical exchange, normalized symbol, side, `MARKET` order type, and quantity. It excludes quote values, time, and execution results.
- A first claim is inserted as `in_progress`. The unique database index is explicitly ensured before claim attempts. A duplicate-key race is resolved by reading the persisted record; if it cannot be read, the service returns a non-success result.
- Same-key/same-fingerprint requests return in-progress, completed-reference replay, or rejected-code replay. Same-key/different-fingerprint returns conflict. Rejections are terminal for that key; a later submission after a rejection must use a new key.
- No TTL, lease takeover, or automatic re-execution exists. A process crash after claim leaves the record in progress indefinitely. It must remain blocked until a future reconciliation design can prove whether an execution transaction committed; a transaction with an unknown commit outcome must never be changed to rejected or retried blindly.

The order model has no request-identity field today. This collection is the persistent request identity. Completed records store only a server-generated result reference; rejected records store a constrained stable code.

## Transaction prerequisite and session propagation

`withMongoTransaction` requires `MONGODB_TRANSACTIONS_ENABLED=true`, a connected database, a successful `hello` topology probe, logical sessions, a writable primary, and a replica set (MongoDB wire version 7 / 4.0+) or sharded deployment (wire version 8 / 4.2+). Standalone/unknown/too-old topologies fail closed. A probe passing is not proof that the deployment permits transactions; transaction-command errors also fail closed. No default application route invokes this helper.

The deployment topology and transaction capability are unknown in this repository. The opt-in is an explicit operator prerequisite, not a claim that production support is verified. Before enabling it, verify the deployed topology and server version with the platform's supported operational tooling, then run a commit/abort smoke test against a non-production replica-set or sharded test deployment. The existing test URI validator does not encode or verify topology, and unit mocks do not prove real MongoDB transaction support.

Later transaction callbacks receive one `ClientSession`; every Mongoose read/write participating in the operation must explicitly use that same session (`save({ session })`, query `.session(session)` or operation options `{ session }`). Do not hide or omit session options. Mongoose 8.24.9 uses the MongoDB 6.20 driver; `withTransaction` can retry its callback for transient transaction errors and retry commit for unknown outcomes. Keep callbacks limited to database work: no HTTP calls, emails, event publishing, or other external side effects. Return success only after `withTransaction` resolves. `transaction_commit_unknown` means reconcile the idempotency/order persistence before responding or attempting anything again.

## Index status

- Idempotency declares unique `(userId, idempotencyKey)` and explicitly calls `createIndexes()` before claims.
- Portfolio declares unique `userId` and explicitly ensures it during portfolio initialization.
- Position declares unique `(userId, exchange, symbol)`; Trade declares unique `(orderId, fillSequence)`.
- Order has non-unique user/creation and user/status/creation indexes, plus a unique sparse `idempotencyRecordId` association; it does not persist the raw key.
- Order and Trade lifecycle services explicitly ensure their declared indexes before lifecycle writes; `positionPersistence.prepare()` explicitly ensures Position indexes before transaction work. No deployed database indexes were inspected or asserted by this implementation. Do not treat schema declarations or ensure paths as database evidence.

## Required atomic patterns for later BUY/SELL work

All examples are design requirements, not operations added by this phase. Use integer paise/share counts and the transaction's same session; check `modifiedCount`/matched status and abort on a failed condition.

- BUY cash: atomically debit with filter `{ userId, availableCashPaise: { $gte: grossValuePaise } }` and update `{ $inc: { availableCashPaise: -grossValuePaise } }`, passing `{ session }`. A prior read is not sufficient. The amount must already be a positive safe integer and must be computed server-side in its eventual phase.
- SELL quantity: atomically decrement with an ownership/listing filter and `quantity: { $gte: sellQuantity, $eq: observedQuantity }`, plus `costBasisPaise: observedCostBasisPaise`; update the same position with `$inc` for quantity and cost basis, passing `{ session }`. The equality checks protect the cost-basis calculation from a stale position snapshot; a zero match requires abort/re-read/re-evaluation in a new transaction, never an unconditional update.
- BUY position creation/increment must use the existing unique `(userId, exchange, symbol)` identity and handle a uniqueness conflict inside the transaction rather than creating duplicate positions.
- Trade creation must preserve unique `(orderId, fillSequence)` and pass the transaction session. Portfolio uniqueness remains one portfolio per `userId`.

No financial model or balance was mutated to establish these patterns.
# Task 10G — Order Lifecycle & Execution Records

This phase adds order/trade persistence contracts only. It adds no public order route and no BUY/SELL financial execution engine.

## Lifecycle contract

- `createPendingOrder` accepts a validated 10B MARKET request and the claimed 10H idempotency record. It verifies authenticated-user scope, the key, request fingerprint, in-progress state, and that no Order is already associated with that claim before inserting a `PENDING` Order.
- The initial workflow supports only `PENDING → FILLED` or `PENDING → REJECTED`. It uses the existing Task 8 transition validator; full fill requires `filledQuantity === quantity`, and rejection requires `filledQuantity === 0` plus a stable lowercase rejection code and timestamp. Existing domain/schema statuses remain available for future compatibility; this service does not create partial fills.
- Terminal writes are conditionally scoped by Order ID, authenticated user ID, `status: PENDING`, and `filledQuantity: 0`. The service validates the state transition before the write; schema validation alone is not treated as transition enforcement.
- Rejected Orders have no execution provenance and create no Trade. Raw provider/database exceptions are not persisted as rejection reasons.

## Trusted eligibility and full-fill persistence

- A fill accepts only the exact successful object registered by the in-process Task 10C eligibility service. A structurally similar client-created object or serialized copy is rejected. The verifier returns defensive copies and checks the original configured quote-age limit and known regular-session bounds again at the fill timestamp.
- The full-fill transaction conditionally updates the Order, creates exactly one Trade at initial `fillSequence: 1`, and finalizes the associated 10H idempotency record as completed. Any failed write/finalization aborts the transaction; unknown commit outcomes remain unknown for later reconciliation.
- The Trade mirrors authenticated owner, Order ID, exchange, normalized symbol, side, and full quantity. Service-layer checks use Task 8 `validateTradeMatchesOrder` and `validateAggregateFillState`; MongoDB cannot enforce those cross-document relationships with a simple reference.
- Trade gross value is `quantity × executionPricePaise`, calculated with `BigInt` and rejected if it exceeds `Number.MAX_SAFE_INTEGER`. Currency is INR; execution price, provider ID, provider/fetch timestamps, realtime mode, and execution timestamp are stored as immutable Trade provenance. No fees, taxes, slippage, settlement, or P&L are included.

The Trade unique index `(orderId, fillSequence)` prevents duplicate fill sequence records when deployed. This initial service always uses sequence 1; the schema keeps positive sequence support for future lifecycle compatibility. The Order has a unique sparse `idempotencyRecordId` association index in addition to the existing user-history indexes.

The 10C trust handle is process-local by design and is not an authorization token. Later 10D/10E orchestration must obtain the result server-side, must not accept quote or fill fields from the browser, and must re-evaluate authoritative exchange-calendar status immediately before execution. The lifecycle service does not retrieve quotes, invoke the provider, debit cash, or mutate positions.

## Recovery and operational limitations

An abandoned 10H claim or an Order left `PENDING` after a crash remains blocked. No automatic claim takeover/retry is introduced. If a transaction commit is unknown, later reconciliation must use the persisted Order, Trade and idempotency state; this phase does not guess whether it succeeded.

Indexes are declared and explicit `createIndexes()` paths are called before lifecycle writes. No live database was contacted, so deployment of these indexes and actual transaction support remain unverified. The existing 10H `MONGODB_TRANSACTIONS_ENABLED=true` gate and topology probe are reused; the helper fails closed if prerequisites are not established.
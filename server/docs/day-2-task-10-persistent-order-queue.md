# Day 2, Task 10 — Persistent Order Queue and Background Processing

## Status and scope

Task 10 adds a MongoDB-backed queue and backend worker around the existing trading, market-data, alert, and notification services. The worker does not replace the financial ledger, order services, market-data cache, event publisher, or Socket.IO implementation. It does not route orders to a broker or exchange.

The queue and processing paths are structurally implemented, but are **not production-ready or operationally verified**. Actual conditional fills and automatic alert evaluation require accepted provider events, verified instrument mappings and entitlement, trustworthy provider timestamps, an available MongoDB transaction deployment, and an authoritative NSE/BSE session calendar. The current streaming composition has empty mappings/entitlements and the default session calendar fails closed, so it does not currently establish live conditional order execution.

## Existing architecture reused

- MongoDB `Order`, portfolio, position, order-idempotency, `Trade`, price-alert, and notification persistence remain authoritative.
- MARKET orders remain on the existing synchronous placement/execution path. Their order, reservation/balance, position, trade, idempotency, and notification writes continue to use existing transaction services; they are not falsely described as queued.
- LIMIT and standalone SELL STOP_LOSS order placement, reservation, cancellation, and expiry continue through `LimitOrderService`.
- Conditional fills delegate order transition, trade creation, execution provenance, and order-fill notification to `orderLifecycle`.
- Normalized accepted price events continue through `MarketDataStreamingService`, its existing quote cache, and `InMemoryMarketDataEventPublisher`; no raw provider payload enters the queue.
- Price alerts use the existing persistence and revision-checked trigger/notification transaction. Persistent notifications remain authoritative; Socket.IO delivery is best-effort.
- Socket.IO subscriptions and background-order subscriptions share the market-data streaming service's provider subscription references. The worker does not rely on a browser or Socket.IO connection to process persisted jobs.

## Persisted job schema

The `background_jobs` collection is modeled by `BackgroundJob` (`server/src/models/background-job.model.ts`). Jobs contain:

- MongoDB job ID, immutable job type and validated immutable payload.
- Optional related order ID and normalized source-event ID.
- SHA-256 deduplication key with a unique index.
- Status, scheduled time, created/updated timestamps, processing start and terminal timestamps.
- Attempt count and per-job maximum attempts.
- Worker ID, random claim token, and lease expiration while processing.
- Safe last error classification/summary/time and last attempt duration.

Payloads deliberately omit client-supplied user and portfolio ownership. Workers fetch authoritative orders/alerts from MongoDB and derive user identity from persisted records. Job payload validation accepts only the schema for the selected type and validated normalized market events.

Event-derived deduplication binds the job purpose, related order/alert ID, provider ID, canonical exchange and symbol, and normalized event ID. This matches the streaming layer's event identity and prevents a provider event ID reused for another instrument from suppressing its job.

### Job types

| Type | Payload | Responsibility |
|---|---|---|
| `ORDER_EXPIRY` | Order ID | Run existing expiry transition, reservation release, bracket-parent propagation, and notification transaction when due. |
| `MARKET_DATA_EVENT` | Validated normalized price event | Transactionally fan out bounded, deduplicated order-evaluation and price-alert jobs, then complete the event job. |
| `ORDER_EVALUATION` | Order ID and normalized event | Re-read the order and, only when all checks pass, execute an existing supported standalone LIMIT or SELL STOP_LOSS fill. |
| `PRICE_ALERT_EVALUATION` | Alert ID and normalized event | Evaluate an alert from the event's actual price fields and use existing alert trigger persistence. |

No queue job is created for routine order CRUD, cancellation, or synchronous MARKET-order execution. Bracket activation, OCO fills, partial fills, and automated bracket parent execution remain unsupported.

The browser stores each authenticated user's pending order idempotency key alongside the exact request fingerprint in local storage so a reload can retry the same market, limit, stop-loss, or bracket request safely. Web Locks serialize key creation across tabs for the same request; the UI refuses to submit if storage or cross-tab locking is unavailable. It reuses the key while the outcome is uncertain and clears it only after a validated success or a known rejection. This key is not an authentication credential; server-side ownership and request-fingerprint checks remain authoritative.

## Job states and transitions

Persisted states are `PENDING`, `PROCESSING`, `RETRY_SCHEDULED`, `COMPLETED`, and `DEAD_LETTERED`.

- New work is `PENDING`.
- An atomic MongoDB `findOneAndUpdate` changes due work to `PROCESSING`, assigns a fresh worker/claim token and lease, and increments attempts.
- Recoverable failures transition to `RETRY_SCHEDULED` with a future schedule.
- Success conditionally transitions to `COMPLETED`.
- Permanent failures, exhausted retries, and uncertain financial outcomes transition to `DEAD_LETTERED`.
- When an order-evaluation or expiry job reaches its attempt limit, it is claimed in terminalization-only mode. The worker atomically marks an eligible pending conditional order `RECONCILIATION_REQUIRED` and dead-letters the job; the order retains its reservation. Invalid or inconsistent order-job references are also terminalized against every valid order ID in the payload and persisted related-order reference, holding those orders when they are eligible standalone conditional orders. This held state is not an ordinary rejection or an execution-ready order.
- Dead-lettered documents are retained for investigation and are never automatically replayed or deleted. Retention cleanup removes only old completed `ORDER_EXPIRY` jobs whose associated order still exists in a known terminal state (`FILLED`, `CANCELLED`, `REJECTED`, or `EXPIRED`). Completed event, evaluation, alert, orphaned-expiry, and otherwise unresolved-reference jobs are retained because their job documents may still be needed for deduplication or investigation. Order/trade/portfolio records remain authoritative. Reconciliation reads unresolved jobs to link them to financial findings and emits dead-letter-specific findings only for dead-lettered jobs.

The queue creates an expiry job inside the same MongoDB transaction that creates an expiring LIMIT/STOP_LOSS order or bracket parent. A bounded cursor-based recovery scan also discovers older pending orders that predate queue introduction and inserts the same deduplicated expiry job. When the worker is enabled, a validated normalized event is persisted as a MongoDB job before the streaming service updates its cache or publishes it to realtime listeners. Event fanout and parent-job completion are committed together.

## Atomic claims, ownership, leases, and recovery

Claims are database-atomic and are not protected by a process-local lock. Conditional completion, retry, dead-letter, and heartbeat updates require the job ID, `PROCESSING` state, worker ID, claim token, and a non-expired lease. A stale worker therefore cannot overwrite a newer claim.

The worker renews leases for long non-financial operations. Market-event fanout and conditional order fills renew the claim and update the job in their MongoDB transaction. For a conditional fill, the order transition, portfolio/position changes, trade, notification source event, and job completion commit atomically. An uncertain conditional financial outcome is never blindly replayed: if the order remains eligible and unfilled, it is transactionally held as `RECONCILIATION_REQUIRED` while the job is dead-lettered; if authoritative state already shows a terminal order, no reservation is released again.

Expiry processing remains safe if a worker is interrupted between the existing expiry transaction and queue acknowledgement: on recovery the worker re-reads the order, recognizes the terminal state, and completes the job without releasing reservations twice. Alert triggers use the existing active/revision-checked state transition and source-event notification deduplication, so retrying an already-triggered alert cannot create a second transition.

Expired processing leases become claimable again if the bounded attempt count permits it. The worker's financial execution path re-reads the persisted order, verifies pending status and reservations inside a transaction, and ties job completion to that transaction. No `exactly-once` delivery guarantee is claimed; delivery is at least once, with idempotent state transitions and authoritative persistence providing duplicate-effect protection.

## Retry and dead-letter policy

Order/event/alert processing attempts are bounded; retries use exponential backoff with jitter and a configured maximum delay. Database/transaction unavailability and processing contention are retryable. Invalid payloads, persisted business-rule failures, and uncertain financial outcomes are terminal. Stale or unsupported market events are completed without execution; they are not retried until they become current. A new accepted event can create a new evaluation job. Dead-lettering one price-alert evaluation records that missed event but does not disable or trigger the alert; a later accepted event can be evaluated independently. One safety exception is order-job terminalization after the attempt limit: the worker retries only the transaction that holds the order and dead-letters the job, without incrementing financial processing attempts, until MongoDB can commit it. This acknowledgement/hold retry has no finite attempt cap because stopping before the atomic hold could leave a pending order eligible for cancellation, expiry, or another evaluation. If MongoDB remains unavailable, the job remains recoverable rather than falsely terminalized.

Dead-letter jobs retain their type, order/event references, attempt count, classification, safe summary, and duration. No public job-claim/status API or automatic dead-letter replay is exposed. The read-only `runTradingReconciliation` scan reports uncertain idempotency claims, held orders, pending orders linked to dead-lettered order jobs, active/missing alerts linked to dead-lettered alert jobs, and market events with incomplete fanout; it does not repair or replay anything. Findings for held/uncertain orders and reservation mismatches include lifecycle state, related dead-letter job IDs when present, retained reservation context, and the authoritative evidence needed before manual recovery. It also compares persisted cash/share reservations with active conditional-order reservations and compares total available-plus-reserved cash with trade-adjusted opening cash. The scan is non-atomic and is investigation evidence, not proof of a stable cross-collection snapshot. Server-side operational tooling may inspect dead-letter records, but any operator-assisted resolution must first compare authoritative order, reservation, trade, idempotency, portfolio, and notification state.

## Market-data and conditional-order processing

When enabled, the streaming service awaits the durable MongoDB event-job insert before updating the in-memory quote cache or publishing to Socket.IO. If persistence fails, the event is reported unaccepted and is not cached or published. The job preserves normalized provider ID, canonical exchange/symbol, provider instrument ID when available, source timestamp, receipt timestamp, data mode, and event ID; raw provider messages and credentials are not persisted. With the worker disabled, this durable ingress is not enabled and no market-event jobs accumulate.

The event worker queries only matching persisted active standalone LIMIT/STOP_LOSS orders and active alerts, preserving exchange plus symbol identity. Fanout is bounded per event. Backend order subscriptions are reconciled independently of browser connections and share provider references with Socket.IO consumers; the configured order-subscription cap leaves resource use bounded. The authenticated order list reports each standalone pending conditional order as worker-disabled, provider-unavailable/disconnected, not currently subscribed, waiting for fresh evidence, or fresh evidence available. A status that is unavailable is shown as unmonitored; a subscription or fresh quote is not itself a promise that an order will execute. Removing a worker subscription does not terminate a provider subscription still retained by Socket.IO.

An order evaluation must pass all of these checks before a fill can commit:

- The job's persisted related-order and source-event references exactly match its validated payload; mismatches are terminal failures and do not execute.
- The persisted order is still pending, unexpired, standalone, and exactly matches the event's exchange and symbol.
- The event is normalized and valid, provider mode is `realtime`, the provider observation is no more than the existing five-second execution-age limit old, and the same event remains the current fresh event in the existing quote cache.
- The event was observed after the order was created and satisfies the existing limit/stop trigger condition.
- The existing market-order eligibility service confirms the exchange's regular continuous session; an unknown/closed session fails closed.
- Existing cash/share reservations, portfolio bounds, position accounting, order transition, trade uniqueness, idempotency association, and notification transaction all succeed.

BUY LIMIT fills release the order's reserved maximum cash and debit only the actual execution value in the same transaction. SELL LIMIT and SELL STOP_LOSS fills consume only their reserved shares and credit proceeds transactionally. No partial execution is fabricated. A standalone STOP_LOSS may now be filled; bracket stop-loss children remain inactive and cannot be filled.

The queue stores provider events and job state durably, but the quote cache, provider connection, subscription references, and event publisher are in memory. The durable event insert is not transactionally coupled to the in-memory cache write; it intentionally precedes that write so a process crash cannot leave a cached/accepted event without a corresponding queue record. After restart, an event job can be recovered and fanned out, but the cache is not restored from persisted events. Since conditional execution requires the exact event to remain the latest fresh cached event, a recovered event without that cache evidence fails closed and cannot execute an order. Old events are not blindly reloaded or replayed because they may have been superseded or may no longer be sufficiently fresh. This leaves an explicit recovery gap: durable event ingress/fanout survives restart, but conditional order fills may require a newer accepted event after restart.

## Price alerts and notifications

Each accepted realtime event fans out bounded evaluation jobs for active alerts matching the exact exchange/symbol. The worker uses only the normalized event price—not fundamentals, technical indicators, candles, or synthetic OHLCV values. It checks alert ownership by resolving the persisted alert ID, requires the event to follow alert creation and to satisfy the existing freshness threshold, then invokes the existing atomic trigger/notification path. Duplicate events/jobs cannot trigger a second alert transition or persistent notification. A missing/stale/unsupported event does not trigger an alert.

Order notifications are created only from actual persisted lifecycle transitions and retain existing transaction-aware source-event deduplication. Realtime notification delivery is not required for queue processing.

## Worker lifecycle and configuration

The API starts the queue after MongoDB connection and index preparation, registers durable event ingestion before market streaming starts, and starts the worker only when enabled. Shutdown stops new claims and waits for active work before closing market streaming and disconnecting MongoDB. Leases and transactional completion allow safe restart recovery.

Configuration is validated from environment variables; defaults are bounded:

| Setting | Default | Bounds |
|---|---:|---:|
| `ORDER_QUEUE_WORKER_ENABLED` | `false` | `true` or `false`; enabling requires `MONGODB_TRANSACTIONS_ENABLED=true` |
| `ORDER_QUEUE_CONCURRENCY` | `2` | 1–16 |
| `ORDER_QUEUE_POLL_INTERVAL_MS` | `1000` | 100–60000 |
| `ORDER_QUEUE_LEASE_MS` | `30000` | 1000–300000 |
| `ORDER_QUEUE_MAX_ATTEMPTS` | `8` | 1–100 |
| `ORDER_QUEUE_RETRY_BASE_MS` | `1000` | 100–60000 |
| `ORDER_QUEUE_RETRY_MAX_MS` | `60000` | 100–3600000, at least the base |
| `ORDER_QUEUE_MAX_EVENT_FANOUT` | `250` | 1–5000 |
| `ORDER_QUEUE_MAX_INSTRUMENT_SUBSCRIPTIONS` | `50` | 1–100 |
| `ORDER_QUEUE_MAX_UNRESOLVED_JOBS` | `10000` | 100–1000000 |
| `ORDER_QUEUE_COMPLETED_RETENTION_MS` | `2592000000` | 86400000–3155760000000 |

There is no Redis, external queue, provider credential, new provider request, or public queue API. Setting the worker disabled stops claims and automatic order-market subscriptions; persisted expiry jobs remain available for later recovery. The in-memory cursor and subscription reconciliation are single-process scheduling conveniences, not the queue's durability or claim-safety mechanism.

MongoDB transactions remain controlled by the existing `MONGODB_TRANSACTIONS_ENABLED` setting, which is `false` in the example template. Task 10 does not enable that setting automatically, and the worker defaults to disabled. Configuration rejects `ORDER_QUEUE_WORKER_ENABLED=true` unless transactions are explicitly enabled. When enabled, startup checks MongoDB's topology before starting market-data ingestion or the worker; a confirmed unsupported topology leaves both disabled, while a transient topology-inspection failure uses the existing database startup retry path. Expiry, event fanout, alert-trigger notification, and conditional-fill transactions still verify transaction support at execution time. There is never a non-transactional fallback.

## Indexes and observability

The queue model declares a unique deduplication-key index, due-job index, expired-lease index, order/status inspection index, source-event/status inspection index, job-type/status/schedule index, and completed-job retention index. Existing order and alert models add indexes for expiry recovery, conditional instrument lookup, and active alert lookup. Definitions are declared in source; deployed MongoDB index creation has not been verified.

Structured logs contain job ID/type, order or source-event reference, attempt, worker ID, duration, outcome, and safe failure class/summary. They do not include user profile data, credentials, authentication tokens, raw provider payloads, or stack traces. Queue admission has a bounded unresolved-job threshold; when reached, new work fails closed rather than being reported as accepted. Pending, processing, retryable, and dead-lettered jobs are never deleted by retention cleanup. After 30 days by default (configurable from one day to 100 years), cleanup may remove a completed expiry job only if its associated order exists and is terminal. Event/evaluation/alert jobs and expiry jobs with missing or nonterminal orders are retained; this intentionally limits cleanup because deduplication keys are stored on job documents. Cleanup runs at most every six hours when non-transactional work is enqueued, and a cleanup failure is logged without blocking enqueue. The capacity check is a persisted-job count before insertion; a burst of concurrent enqueues may briefly exceed the threshold, so this is a project-level growth safeguard rather than a strict distributed quota.

## Known limitations and deferred verification

- IndianAPI has no verified streaming capability in this integration; its existing fail-closed behavior is unchanged. Its adapter and Finnhub's REST adapter can request individual quotes, but current NSE/BSE mapping/entitlement coverage, source-timestamp freshness, and rate-limit evidence are not sufficient for conditional execution. The runtime provider factory also does not activate Finnhub REST. REST quotes are not converted into the exact fresh realtime stream events required by the existing transaction-backed conditional executor, so no independent REST polling is used. Current Finnhub streaming is configured with empty NSE/BSE mappings and entitlements. No extra IndianAPI request or API credit was used.
- Verified provider timestamps, full NSE/BSE listing mappings, account entitlements, and a trustworthy exchange-session calendar are still required before conditional fills or automatic alert evaluation can be considered operational. The default calendar is unavailable and denies execution.
- Backend conditional subscriptions are independent of browser connections but capped and share the existing provider subscription limit. Reconciliation rotates through sorted pages, so instruments outside the current page can still miss brief trigger crossings between subscription windows. The authenticated order list marks worker-disabled, provider-unavailable/disconnected, not-currently-subscribed, and awaiting-fresh-quote states explicitly; it does not claim that unsupported or currently unsubscribed instruments are monitored, and it does not guarantee uninterrupted trigger coverage.
- Persisted market-event jobs survive backend restarts and are processed at least once with idempotent consumers. Events that fail validation or whose durable insert fails are not accepted; upstream Finnhub replay/recovery semantics are not established, so such provider events may be lost. There is no provider replay cursor or cross-instance event publisher/cache.
- Queue admission is bounded by the unresolved-job count, but the count check is not a strict multi-instance quota. Completed-job cleanup is deliberately narrow; completed event/evaluation/alert jobs remain stored because their unique job records preserve deduplication, so total MongoDB storage is not strictly bounded. Dead-lettered work intentionally counts against capacity and remains available for investigation; reaching the cap requires operator review rather than automatic deletion.
- MongoDB transaction support and deployed indexes have not been verified. Ordinary processing attempts are bounded; order-job terminalization can remain retry-scheduled beyond that limit until the order hold and dead-letter transition commit atomically. Financial transitions do not fall back to non-transactional writes.
- Bracket parent execution, child activation, OCO fills, partial fills, cancellation jobs, and a public dead-letter management interface remain unsupported.
- Bracket creation remains a limited record/reservation workflow only: the BUY LIMIT entry is reserved, while both exit children remain inactive and do not reserve shares. No entry execution, child activation, OCO, trigger execution, cancellation coupling beyond the parent behavior, or partial-fill workflow is supported; the UI and API must not imply otherwise.

**Testing and verification: NOT RUN — explicitly deferred until final Signalist project-wide testing.**
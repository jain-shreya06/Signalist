# Day 2 — Task 11: Price Alerts

## Recovery/status assessment

The targeted pre-change inspection found no Task 11 alert model, service, routes, UI, tests, or documentation. Existing reusable behavior was present for NSE/BSE exchange-aware identity validation and provider quote freshness/provenance (`server/src/domain/market-data/`), integer-paise validation, Better Auth session verification, user-scoped MongoDB persistence, idempotency keys, and page-based history queries. No existing notification persistence/service was found in the inspected application paths.

| Area | Initial status | Implementation in this task |
| --- | --- | --- |
| Price-alert domain/model | MISSING | Added typed ABOVE/BELOW model and four explicit states. |
| Authenticated, user-owned CRUD | MISSING | Added session-protected routes and owner-scoped repository operations. |
| Configuration and threshold validation | MISSING | Reused market-data identity validation and integer-paise rules. |
| Idempotency/duplicate handling | MISSING | Added user/key unique index and request fingerprint replay checks. |
| Evaluation boundary | MISSING | Added deterministic quote validator/evaluator and conditional trigger update; Task 10 later connected normalized events through durable evaluation jobs. |
| Frontend | MISSING | Added protected create/list/edit/lifecycle interface and monitoring disclaimer. |
| Alert tests/docs | MISSING | Added focused domain, service, persistence, route, and client tests plus this document. |

## Domain, identity, and amounts

Alerts are independent user configuration records; they do not create or modify orders, trades, cash, positions, or portfolio balances. An alert identifies an instrument by the canonical pair `{ exchange, symbol }` and stores `instrumentKey` as `NSE:<SYMBOL>` or `BSE:<SYMBOL>`. The existing market-data identity normalizer performs syntax validation and canonicalization. Passing syntax validation does **not** prove that an instrument is listed, tradable, or currently covered by a provider. No provider lookup or market price is used on create/update.

Supported one-time conditions:

- `ABOVE`: `observedPricePaise >= thresholdPaise`.
- `BELOW`: `observedPricePaise <= thresholdPaise`.

`thresholdPaise` and observed prices are positive safe integers; all comparisons are integer comparisons. INR form input is parsed using the existing exact rupee-to-paise parser. Zero, negative, fractional-paise, unsafe values, unsupported conditions, malformed symbols/exchanges, extra request fields, and invalid labels are rejected. Labels are optional and limited to 120 printable characters.

The Mongo model persists owner ID, canonical exchange/symbol identity, condition, threshold, optional label, status, timestamps, and idempotency key/fingerprint. `triggeredAt` and `triggeredPricePaise` default to `null` and must either both be absent or both be present only for a `TRIGGERED` alert. Creation, editing, disable, enable, and cancellation never populate trigger metadata.

## Lifecycle policy

The states are `ACTIVE`, `DISABLED`, `TRIGGERED`, and `CANCELLED`:

- `ACTIVE` can be edited, disabled, cancelled, or conditionally triggered.
- `DISABLED` can be edited, re-enabled, or cancelled.
- `TRIGGERED` is terminal and one-time; it cannot be edited or reset to active.
- `CANCELLED` is terminal; repeated cancel is idempotent and other mutations are rejected.

An alert can only be triggered once. Actual observation timestamp and price are written only by the evaluation service after a valid observation satisfies the condition. A conditional update requires the same owner, instrument, active state, condition, threshold, and alert revision (`updatedAt`) that was evaluated. This prevents duplicate triggering and stale-configuration evaluation races.

## API

Every route requires the existing Better Auth verified session. The owner ID comes only from `session.user.id`; clients cannot supply it. Queries and mutations always include `userId`, and a foreign-owned ID returns the same `404 price_alert_not_found` response as a missing ID. Responses set `Cache-Control: no-store`; errors do not include database details.

| Method and path | Purpose |
| --- | --- |
| `POST /api/price-alerts` | Create; requires `Idempotency-Key` header and `{ exchange, symbol, condition, thresholdPaise, label? }`. |
| `GET /api/price-alerts` | List owner alerts, newest first; optional `status`, `exchange`, `symbol`, `page`, `pageSize`. |
| `GET /api/price-alerts/:alertId` | Retrieve one owner alert. |
| `PATCH /api/price-alerts/:alertId` | Replace supported configuration for an active or disabled alert. |
| `POST /api/price-alerts/:alertId/disable` | Disable an active alert. |
| `POST /api/price-alerts/:alertId/enable` | Re-enable a disabled alert. |
| `DELETE /api/price-alerts/:alertId` | Terminally cancel an active or disabled alert. |

List defaults to page size 20, caps page size at 100 and offset at 1,000,000, and rejects invalid or unknown filters. MongoDB applies owner/filter predicates, sorting (`createdAt DESC, _id DESC`), skip, and limit; it does not load a user's full history into application memory.

## Idempotency and indexes

Create requires a validated client-generated idempotency key. A SHA-256 fingerprint binds the key to the authenticated user and canonical alert configuration. The unique `{ userId, idempotencyKey }` index prevents concurrent duplicate inserts. A retry with the same fingerprint returns the original alert; reusing the key for a different configuration returns `409 idempotency_conflict`. A different key may intentionally create a second otherwise-identical alert. On a write error, persistence checks the scoped key once to resolve a possible committed write; if that lookup also fails, the operation fails closed and the same key can safely be retried. There is no claim timeout/deletion or blind write retry.

Declared indexes:

- Unique `{ userId: 1, idempotencyKey: 1 }` for ownership-scoped replay and concurrent duplicate prevention.
- `{ userId: 1, createdAt: -1, _id: -1 }` for default list ordering.
- `{ userId: 1, status: 1, createdAt: -1, _id: -1 }` for status-filtered listing.
- `{ userId: 1, exchange: 1, symbol: 1, createdAt: -1, _id: -1 }` for owner-scoped instrument filtering with stable list ordering.

The service ensures declared indexes before operations. Index definitions are covered by tests, but creation on a real MongoDB server was not verified in this environment. No multi-document transaction is used or needed: alert creation/state changes are single-document operations, and they do not mutate financial records.

## Evaluation and notifications boundary

`evaluatePriceAlert` and the internal `evaluateObservation` method validate real quote evidence. Task 10 also connects `evaluateEvent` to durable `PRICE_ALERT_EVALUATION` jobs created from accepted normalized provider events. The worker uses the event's actual price, canonical exchange/symbol, provider provenance, source and receipt timestamps, and existing freshness checks; the alert transition remains owner/instrument/revision checked and one-time.

On a genuine trigger, the existing notification persistence integration writes the alert transition and its user-scoped notification in the same MongoDB transaction. Duplicate event/job retries cannot create a second trigger or notification. This integration is conditional, not an operational market-data claim: the worker is disabled by default, and current provider mappings/entitlements and authoritative exchange-session data are not established. No browser push is claimed; Socket.IO delivery remains best-effort with persisted HTTP resynchronization.

## Frontend

The protected `/app/price-alerts` page supports NSE/BSE, symbol, ABOVE/BELOW, INR threshold, optional label, create, list pagination, edit, disable, re-enable, cancellation confirmation, refresh/retry, and loading/empty/error/success states. It shows trigger metadata only for records validated as `TRIGGERED` with both real trigger fields. INR output formats paise without floating-point calculations. Automatic evaluation depends on the Task 10 worker and verified market-data/session prerequisites; the page does not display a fabricated current price.

## Tests and verification

Focused tests are in `tests/price-alert-domain.test.ts`, `tests/price-alert-service.test.ts`, `tests/price-alert-persistence.test.ts`, `tests/price-alert-route.test.ts`, and `tests/price-alert-client.test.ts`; they are imported by `tests/all.test.ts`. They cover ABOVE/BELOW boundaries, identity/amount/label validation, stale/future/malformed quote rejection, lifecycle, owner isolation, CRUD routes, idempotent replay/conflict and concurrent attempts, distinct identical alerts, uncertain-write fail-closed behavior, owner-scoped filtering/pagination, compare-and-set trigger behavior, API parsing, and monitoring disclosures.

Final verification executed during this continuation:

- Focused alert suites: `node --import tsx --test tests/price-alert-domain.test.ts tests/price-alert-service.test.ts tests/price-alert-persistence.test.ts tests/price-alert-route.test.ts tests/price-alert-client.test.ts` — 24 passed, 0 failed.
- Full suite: `npm test` — 620 passed, 0 failed, skipped, cancelled, or todo.
- Integration guard: `npm run test:integration-guard` — 35 passed, 0 failed or skipped.
- `npm run typecheck` — passed for client and server.
- `npm run lint` — passed with no ESLint issues.
- `npm run build` — client production build and server TypeScript build passed; Vite/Node emitted a non-blocking `module.register()` deprecation warning.
- `git diff --check` — passed; Git printed only LF-to-CRLF conversion warnings.

These are newly executed results for this continuation, not historical test results. No live market provider or production database was used by tests.

## Explicitly deferred / limitations

- Automatic market-event evaluation is integrated through the persistent Task 10 queue, but the worker is disabled by default and current provider/calendar prerequisites block operational claims. Redis remains postponed; no browser push is implemented.
- A syntactically valid symbol is not evidence that NSE/BSE or a provider currently lists it.
- Real MongoDB index creation and replica-set behavior have not been verified here.
- No production-readiness claim is made.

Task 11's historical verification results above predate the current remediation. No tests, builds, typechecks, lint, or runtime verification were run for the current remediation; project-wide testing remains deferred.
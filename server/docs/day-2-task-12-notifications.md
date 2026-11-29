# Day 2 — Task 12: Notifications

## Recovery assessment

The targeted pre-change inspection found no notification model, persistence service, API routes, frontend, tests, or Task 12 documentation. The repository already supplied the required integration points: Better Auth session retrieval, MongoDB/Mongoose models and indexes, transaction wrappers, order lifecycle services, Task 11's conditional alert trigger boundary, and the Task 13 order/trade history UI.

| Area | Initial status | Result |
| --- | --- | --- |
| Persistent notification model and indexes | MISSING | Complete |
| Owner-scoped persistence and read state | MISSING | Complete |
| Authenticated paginated/count/read API | MISSING | Complete |
| Source-event deduplication | MISSING | Complete |
| Safe lifecycle integrations | MISSING | Complete for the event set below |
| Frontend list, unread badge, and read controls | MISSING | Complete |
| Socket.IO/live delivery | OUT OF SCOPE in original Task 12 | Persisted notification events now use the existing best-effort Socket.IO publisher; HTTP remains the recovery path. No browser push is implemented. |

No pre-existing Task 12 implementation was replaced. Existing Tasks 5, 7, 8, 9, 11, and 13 were preserved; lifecycle integration changes are narrowly confined to their existing transactional services.

## Model and lifecycle

`Notification` documents persist:

- Mongoose `_id`, authenticated `userId`, controlled `category` and `eventType`.
- Internally generated `title` and `message` (not client-supplied notification content).
- `isRead`, `createdAt`, and nullable `readAt`.
- A stable `sourceEventId`, plus `relatedResourceType` and `relatedResourceId` for navigation.

Supported categories are `ORDER_LIFECYCLE` and `PRICE_ALERT`. Supported event types are `ORDER_PLACED`, `ORDER_FILLED`, `ORDER_REJECTED`, `ORDER_CANCELLED`, `ORDER_EXPIRED`, and `PRICE_ALERT_TRIGGERED`. The schema validates category/event/resource/source identity consistency and read timestamp consistency. New documents are unread. Reading is monotonic: read records remain in history, repeated read calls preserve the original timestamp, and there is no delete or unread operation.

Source-event identities use resource identifiers and event types, not message content:

- Order placement/cancellation/expiry/rejection: `order:<orderId>:<event-type>`.
- A genuine fill: `trade:<tradeId>:order_filled`.
- A one-time alert trigger: `price-alert:<alertId>:triggered`.

A unique `(userId, sourceEventId)` index prevents duplicate records for one owner's event while allowing another user to have the same source identity. Sequential replays return the persisted notification if all event fields match. Conflicting reuse fails closed; a concurrent unique-index race aborts the source transaction rather than reporting success.

## API

All endpoints require a verified Better Auth session. User identity comes only from the session; owner IDs are not accepted as query or body authority. Every read/update query is owner-scoped. Foreign-owned notification IDs return the same not-found response as unknown IDs. Responses use `Cache-Control: no-store` and safe error codes.

| Method and path | Behavior |
| --- | --- |
| `GET /api/notifications` | List newest first; optional `readState=read\|unread`, `page`, and `pageSize` filters |
| `GET /api/notifications/unread-count` | Count persisted unread records for the session owner |
| `PATCH /api/notifications/:notificationId/read` | Mark one owned notification as read; empty body only |
| `POST /api/notifications/read-all` | Mark currently unread records for the owner as read; empty body only |

Pagination defaults to 20, caps at 100, bounds the maximum offset, validates positive safe-integer inputs, and uses database filtering/pagination. Sorting is deterministic: `createdAt` descending and `_id` descending. Mark-all returns the actual timestamp written and a persisted unread count; concurrent new events can correctly leave a nonzero unread count.

## Event integrations and transaction safety

Event writes use the same MongoDB `ClientSession` and transaction as their source transition. A notification persistence error propagates and aborts that transaction; there is no fire-and-forget write or swallowed error. This avoids success notifications for aborted operations and does not change cash, positions, portfolio values, orders, or trades beyond the source feature's existing transaction behavior.

- **Limit orders, stop-loss orders, and bracket orders:** successful persisted placement, cancellation, and expiry can emit notices in the order/reservation transaction. Bracket notices are for the parent only; inactive children do not imply execution. Existing limit/stop-loss/bracket services do not support fills, so no fill notice is emitted for them.
- **Market orders:** a fill notice is written only after the actual `Trade` record and FILLED order transition are persisted in the existing transaction. A persisted market-order rejection can generate a rejection notice. The transient market-order PENDING state is not separately notified; failed validation or a failed transition produces no success notice.
- **Price alerts:** the existing owner/instrument/status/revision-checked ACTIVE-to-TRIGGERED compare-and-set and its notification share a transaction. The notice uses the persisted actual trigger price and provider observation timestamp. Alert creation, disable, cancellation, nonmatching evaluation, or a failed compare-and-set produces no trigger notice.
- **Partial fills:** unsupported by the current trading domain and therefore do not produce partial-fill notifications.

Task 10 connects accepted normalized market events to bounded persistent price-alert evaluation jobs. The worker's genuine trigger path uses the existing trigger/notification transaction, so automatic alert-trigger notifications are integrated in source. This remains conditional: the worker is disabled by default, market-data coverage and entitlement are unverified, and the default exchange calendar fails closed. Socket.IO delivery is best-effort and not operationally verified. Redis and browser push are not used.

## Frontend

`/app/notifications` provides a paginated list, all/read/unread filter, persisted unread count, refresh/retry, empty/loading/error states, read/unread distinction, mark-one and mark-all actions, and related links to order history or price alerts. Read timestamps are taken from the API response. A navigation badge fetches the persisted unread count on authenticated app load and updates after successful read actions. Fetching the list does not mark records read. Connected sessions refresh history when a persisted notification changes; HTTP remains the recovery source.

## Indexes

`NotificationSchema` declares:

- `uniq_notifications_user_sourceEventId`: unique owner-scoped source deduplication.
- `idx_notifications_user_createdAt_id`: owner history sorted by creation time and stable ID.
- `idx_notifications_user_isRead_createdAt_id`: owner read-state filtering, unread counts, and sorted history.

Indexes are requested through Mongoose `createIndexes()` during notification persistence preparation. They were not verified against a live MongoDB deployment.

## Verification and limitations

Newly run during this continuation:

- Focused notification, order lifecycle, limit-order, and alert persistence tests: **77 passed, 0 failed**.
- Full `npm test`: **643 passed, 0 failed, 0 skipped**.
- `npm run test:integration-guard`: **35 passed, 0 failed**.
- `npm run typecheck`, `npm run lint`, and `npm run build`: passed.
- `git diff --check`: passed; Git emitted only LF-to-CRLF working-copy warnings.

These are test-fixture and local build results. No MongoDB replica-set transaction or deployed index creation was verified; no production database, live market provider, real-time delivery, or production-readiness claim is involved. The Vite build emitted a non-blocking Node `module.register()` deprecation warning.

The verification results above are historical. No tests, builds, typechecks, lint, or runtime verification were run for the current remediation; project-wide testing remains deferred.
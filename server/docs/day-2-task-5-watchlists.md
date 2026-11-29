# Day 2, Task 5 — Persisted Watchlists

## Scope

Watchlists are an authenticated, persisted collection of canonical Indian-equity identifiers. They store no market prices, quote metadata, trade quantities, orders, portfolio balances, or holdings. Task 6 adds transient validated quote presentation and authenticated subscriptions without changing this persistence model; the Task 3 ingestion pipeline remains the only market-data source, and Redis remains postponed.

## Recovery audit and final checklist

At recovery, Git showed these modified tracked files: `client/src/App.tsx`, `client/src/auth/auth-pages.tsx`, `client/src/index.css`, `server/src/app.ts`, and `tests/all.test.ts`. The following Task 5 files were already present but untracked: `client/src/watchlists/watchlists-api.ts`, `client/src/watchlists/watchlists-controller.ts`, `client/src/watchlists/watchlists-page.tsx`, this document, `server/src/domain/watchlists/watchlist.types.ts`, `server/src/models/watchlist-collection.model.ts`, `server/src/routes/watchlist.route.ts`, `server/src/services/watchlist-persistence.service.ts`, `server/src/services/watchlist.service.ts`, `tests/helpers/watchlist-fixture.ts`, and the five `tests/watchlist-*.test.ts` / `tests/watchlists-client.test.ts` suites. Git cannot establish when those untracked files were created; all were preserved as existing recovery work. The older `database/models/watchlist.model.ts` and `lib/watchlist/*` belong to the inactive Next.js application and were left unchanged.

| Requirement | At recovery | Final status | Evidence and completion |
| --- | --- | --- | --- |
| A. Persistence | PARTIAL | COMPLETE | Mongoose aggregate stores owner, timestamps, ordered watchlists/instruments, counts, and revisions. Duplicate-key recovery now reads through the injected collection and has a regression test. |
| B. CRUD | COMPLETE | COMPLETE | Authenticated API/service/repository paths implement list, get, create, rename, delete, add, remove, and reorder. |
| C. Authentication and authorization | COMPLETE | COMPLETE | Routes derive owner from Better Auth; owner-scoped repository predicates hide cross-user resources as not found; request owner fields are rejected. |
| D. Instrument identity | DEFECT | COMPLETE | Server uses the canonical market-data validator; client now reuses its existing market-data normalizer and exchange constants. NSE/BSE remain separate identities. |
| E. Duplicate prevention | COMPLETE | COMPLETE | Atomic owner-document predicates check normalized names and `(exchange, symbol)`; schema validation rejects duplicate embedded identities. |
| F. Ordering | COMPLETE | COMPLETE | Embedded array order is persisted; reorder requests require a full unique permutation and use revision compare-and-set. |
| G. Limits and validation | COMPLETE | COMPLETE | Server centralizes 20 watchlists, 64-character names, and 250 instruments per list; name and canonical identity validation are server-enforced and documented. |
| H. Backend/API | COMPLETE | COMPLETE | Express routes provide strict request shapes, stable errors/statuses, no-store responses, ownership checks, and persisted outcomes. |
| I. Frontend | COMPLETE | COMPLETE | Protected React page supports list selection, create/rename/delete, add/remove, reordering, loading/empty/error/success states, and no fabricated prices. |

The recovery baseline passed the full test suite (495 tests), typecheck, lint, build, integration guard (27 tests), and `git diff --check`. Final verification is recorded below after the recovery fixes. Changes to the tracked files and the untracked Task 5 files were preserved; no legacy application files or unrelated Day 1 code were changed.

## Data model and persistence

`WatchlistCollection` in `server/src/models/watchlist-collection.model.ts` stores one bounded aggregate document per authenticated user in `watchlist_collections`:

- The root has immutable `userId`, ordered `watchlists`, `watchlistCount`, an optimistic `revision`, and Mongoose `createdAt`/`updatedAt` timestamps.
- Watchlists have generated ObjectId identifiers, normalized display name and comparison key, ordered embedded instruments, counts, and creation/update timestamps.
- Instruments have generated ObjectId identifiers, canonical `exchange` + `symbol`, and `addedAt`. NSE and BSE are separate identities; the same symbol on both exchanges is allowed.
- Mongoose schema validation rejects malformed identities, invalid names/counts, and duplicate exchange-symbol pairs in an embedded list.

The named unique `{ userId: 1 }` index (`uniq_watchlist_collections_userId`) makes the owner document the indexed lookup boundary and prevents duplicate owner aggregates. The persistence adapter uses the established non-destructive `createIndexes()` convention. The aggregate design avoids multikey-index assumptions for uniqueness inside arrays: name and instrument duplicates are prevented by conditional atomic document updates, with the full `(exchange, symbol)` pair in the instrument predicate. The 20-watchlist and 250-instrument caps keep this embedded data bounded; all mutations to a single aggregate are atomic at the MongoDB document level. These MongoDB guarantees are based on the operation design and were not exercised against a live database in this task.

## Ownership and service boundary

`server/src/routes/watchlist.route.ts` obtains the owner from the Better Auth server session for each request. Request bodies do not accept an owner field; strict request-shape checks reject extra fields such as `userId`. Every repository read or write includes the authenticated `userId`, and a resource belonging to another user is reported as not found. The service never calls market-data providers and does not require Finnhub mapping or quote availability to save a validated canonical identity.

`server/src/services/watchlist.service.ts` owns normalization, centralized limits, mutation outcomes, and complete-permutation reorder validation. `server/src/services/watchlist-persistence.service.ts` implements the MongoDB adapter. Reorders read a revision and update only if the same owner document still has that revision; a concurrent change returns `concurrent_modification` rather than silently overwriting the newer order. Simple create, rename, delete, add, and remove mutations use single-document conditional updates and do not require transactions.

## Limits and normalization

Central server limits are in `server/src/domain/watchlists/watchlist.types.ts`:

| Rule | Limit |
| --- | ---: |
| Watchlists per user | 20 |
| Watchlist name | 1–64 characters after trim and whitespace collapse; ASCII C0/DEL controls are rejected |
| Instruments per watchlist | 250 |
| Canonical symbol | Existing market-data identity validator; up to 30 supported ASCII letters, digits and approved punctuation |

Names are trimmed, internal whitespace is collapsed, and the NFKC/lowercase `nameKey` prevents duplicate names for one user while allowing different users to use the same name. The display casing is retained. Instruments reuse `validateInstrumentIdentity`; exchange and symbol are normalized and exchange-specific. No instrument master is added: validation establishes canonical syntax/exchange identity, not current listing status, SME/Main Board classification, or provider availability. The current supported identifier syntax should therefore not be interpreted as proof that an instrument is listed or entitled for live data.

## HTTP API

All endpoints are under `/api/watchlists`, require a Better Auth session, and return `Cache-Control: no-store`. Dates are ISO-8601 UTC strings. Error responses contain only a stable `{ "error": "code" }` value; internal database exceptions are mapped to `unavailable`.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /api/watchlists` | — | `{ watchlists: WatchlistSummary[] }` in persisted order |
| `POST /api/watchlists` | `{ name }` | `201 { watchlist: Watchlist }` |
| `GET /api/watchlists/:watchlistId` | — | `{ watchlist: Watchlist }`, including ordered instruments |
| `PATCH /api/watchlists/:watchlistId` | `{ name }` | `{ watchlist: Watchlist }` |
| `DELETE /api/watchlists/:watchlistId` | — | `{ deleted: true }` |
| `POST /api/watchlists/:watchlistId/instruments` | `{ exchange, symbol }` | `201 { instrument }` |
| `DELETE /api/watchlists/:watchlistId/instruments` | `{ exchange, symbol }` | `{ removed: true }` |
| `PATCH /api/watchlists/order` | `{ watchlistIds }` | `{ watchlists: WatchlistSummary[] }` |
| `PATCH /api/watchlists/:watchlistId/instruments/order` | `{ instrumentIds }` | `{ watchlist: Watchlist }` |

`WatchlistSummary` contains `id`, `name`, `instrumentCount`, `createdAt`, and `updatedAt`. A full `Watchlist` also contains `instruments`, each with `id`, `exchange`, `symbol`, and `addedAt`. Reorder payloads must contain every current ID exactly once; stale revisions and incomplete or duplicate arrays are rejected. Stable order is persisted in the embedded arrays.

Error codes include `unauthorized`, `invalid_request`, `invalid_name`, `duplicate_name`, `watchlist_limit_reached`, `watchlist_not_found`, `invalid_instrument`, `duplicate_instrument`, `instrument_limit_reached`, `instrument_not_found`, `invalid_order`, `concurrent_modification`, and `unavailable`.

## Frontend

The protected React route `/app/watchlists` uses `client/src/watchlists/watchlists-api.ts` for same-origin, cookie-authenticated, no-store requests and strict response parsing. `WatchlistsController` refreshes from persisted API state after successful mutations and prevents overlapping UI submissions. The page supports list selection, create/rename/delete, NSE/BSE selection, symbol validation, add/remove, and accessible move-up/move-down ordering. Task 6 displays only validated transient normalized quotes when supplied by the existing cache/stream path; missing, stale, unsupported, disconnected, and connected-without-data states remain explicit. Server ownership remains authoritative.

## Tests and verification boundaries

`tests/watchlist-domain.test.ts`, `tests/watchlist-persistence.test.ts`, `tests/watchlist-service.test.ts`, and `tests/watchlist-route.test.ts` cover domain/model rules, query predicates through an injected Mongoose model, service behavior, authorization, error mapping, and route registration with deterministic fixtures. `tests/watchlists-client.test.ts` covers response parsing, cookie/no-store request configuration, controller state, and rendered loading/empty/content states. These mocked and fixture-based tests do not establish actual MongoDB update semantics, index creation in a deployment, or cross-process race behavior.

Final recovery verification passed: the focused watchlist suites passed 30 tests; `npm test` passed 496 tests; `npm run test:integration-guard` passed 27 tests; `npm run typecheck`, `npm run lint`, `npm run build`, and `git diff --check` all passed. The build emitted a Node.js `module.register()` deprecation warning but completed successfully.

No live provider, production database, or database integration test is used by this feature’s verification. Run the existing guarded integration suite only in its separately validated isolated local test setup if future integration coverage is added. Day 1 trading and authentication remain intact; Task 7 intentionally extends the shared portfolio, position, and idempotency persistence for reservations and limit-order lifecycle handling.
# Task 11E — MongoDB Integration Test Infrastructure

## Environment choice

The repository has no Docker Compose setup. Docker is installed in the implementation environment, but its daemon/API is unavailable, and neither `mongod` nor `mongosh` is installed. A Compose-backed replica set could not be verified here, so this phase uses a dedicated local MongoDB process as the reproducible alternative; MongoDB is required because these tests exercise real persistence and transaction topology.

For local runs, use a separate data directory and bind only to loopback. Never point the integration URI at a development or production database. Atlas is allowed only as the dedicated `signalist_test` target under the guarded mode below.

## Start an isolated single-node replica set (PowerShell)

Install MongoDB Community Server and MongoDB Shell if they are not already available. These are the MongoDB server and client tools needed to run a real local replica set; no test-only npm dependency or container runtime is required.

In a dedicated PowerShell window, create a private test data directory and start the server:

```powershell
New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\Signalist\mongodb-integration-data"
mongod --dbpath "$env:LOCALAPPDATA\Signalist\mongodb-integration-data" --replSet rs0 --bind_ip 127.0.0.1 --port 27018
```

In another PowerShell window, initialize the replica set once:

```powershell
mongosh 'mongodb://127.0.0.1:27018/admin' --eval 'rs.initiate({_id: "rs0", members: [{_id: 0, host: "127.0.0.1:27018"}]})'
```

Wait for the member to become `PRIMARY`:

```powershell
mongosh 'mongodb://127.0.0.1:27018/admin' --eval 'rs.status().members.map(member => ({name: member.name, state: member.stateStr}))'
```

The `--dbpath` must be a new, dedicated test directory, not an existing MongoDB data directory. Keep `mongod` running while tests execute; stop it with `Ctrl+C`. Remove the dedicated test data directory only after the server is stopped and only when its test contents are no longer needed.

## Configure and run

For local replica-set tests, set the URI in the PowerShell session that will run the checks. It explicitly names the test database and replica set:

```powershell
$env:MONGODB_TEST_URI = 'mongodb://127.0.0.1:27018/signalist_test?replicaSet=rs0&retryWrites=true&w=majority&appName=signalist-test'
npm run test:db
npm run test:integration
```

`npm run test:db` performs a read-only connection and `hello` topology readiness check. It distinguishes a wrong/unverified target, a connection failure, and an unsuitable topology. For local mode, only a single-member replica set whose advertised member is loopback, with logical sessions, a writable primary, and MongoDB wire version 7 or later, is reported ready. A successful TCP/MongoDB connection alone is not transaction readiness.

`npm run test:integration` requires `MONGODB_TEST_URI`, validates and hashes the approved integration files/helpers, runs the same readiness check, and only then launches the approved test files in a separate process with a minimal environment. Test files run serially; individual tests use unique identifiers and scoped cleanup. The normal `npm test` command does not run the real-database suite. `npm run test:integration-guard` runs only local fixture-based safety tests and needs no MongoDB server.

## Explicit Atlas test mode

Atlas is allowed only when `SIGNALIST_ATLAS_TESTS=true` is explicitly supplied to both `npm run test:db` and `npm run test:integration`, and `MONGODB_TEST_URI` is supplied through an approved secret/environment manager. Do not put credentials in this document, `.env`, source code, command history, or logs. The URI must use `mongodb+srv://`, a host beneath `mongodb.net`, and the exact path `/signalist_test`; the runner rejects other database paths and never falls back to `MONGODB_URI`. The test URI is not echoed by the runner.

After securely supplying the URI and opting in, run:

```powershell
$env:SIGNALIST_ATLAS_TESTS = 'true'
npm run test:db
npm run test:integration
```

The readiness check accepts an Atlas replica set whose advertised members are all under `mongodb.net`, or an Atlas router response, and still requires logical sessions, a writable primary, and MongoDB wire version 7 or later. These checks do not prove that the configured cluster is owned by Signalist or that its account permissions are limited to the test database; use a least-privilege Atlas database user scoped to `signalist_test`.

## Safety and database lifecycle

- The integration connector requires `SIGNALIST_INTEGRATION_TESTS=true`, uses only `MONGODB_TEST_URI`, pins Mongoose to `signalist_test`, and refuses to reuse an already-open default connection.
- Local URI validation requires `mongodb://`, exactly `/signalist_test`, one loopback host (`localhost`, `127.0.0.0/8`, or `::1`); local readiness still requires exactly one advertised loopback replica-set member. Atlas SRV connections require the explicit `SIGNALIST_ATLAS_TESTS=true` opt-in and an Atlas-style `*.mongodb.net` host. Both modes reject fragments, database/routing overrides, unknown query options, and reuse of the `MONGODB_URI` endpoint when it targets `signalist_test`, including URI query variants and `dbName` overrides. There is no fallback to `MONGODB_URI` or dotenv-loaded application configuration.
- `prepareTestDatabase()` creates the declared trading model indexes with `createIndexes()` only. It does not synchronize, drop, or rebuild indexes.
- `resetTestDatabase()` is disabled and always refuses database-wide resets. No integration runner drops a database or collection. Fixtures use unique run identifiers, check their owner namespace is unused, and clean only documents matching their own generated identifiers in `finally` blocks.
- `disconnectFromTestDatabase()` closes only a connection established by the guarded test connector.
- The integration manifest protects approved test and database-helper files with SHA-256 checks, but this is not a JavaScript sandbox. Review any approved test/helper change before refreshing its manifest hash.

The Task 5 suite `tests/integration/watchlists.integration.test.ts` verifies persisted watchlist CRUD, exchange-aware identities, stable ordering, revision compare-and-set behavior, duplicate additions, owner isolation, the owner index, and duplicate-key recovery. It uses three UUID-tagged owner IDs and a preflight query; cleanup deletes only documents matching those owner IDs. No Atlas run is considered complete until this suite has actually executed against the approved Atlas test database.

No live or production database was contacted while adding Atlas support. Atlas integration execution remains blocked when `MONGODB_TEST_URI` or the explicit opt-in is absent. Task 11F owns substantive transaction and concurrency scenarios.
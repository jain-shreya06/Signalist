import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import {
  ATLAS_TEST_OPT_IN,
  classifyTestDatabaseTopology,
  connectToTestDatabase,
  resetTestDatabase,
  TEST_DATABASE_NAME,
  validateTestMongoUri,
} from "../server/src/test-database.ts";

const VALID_TEST_URI = "mongodb://test-user:test-password@127.0.0.1:27017/signalist_test?replicaSet=rs0&retryWrites=true&w=majority&appName=signalist-test";
const VALID_ATLAS_URI = "mongodb+srv://atlas-user:atlas%40password@cluster0.example.mongodb.net/signalist_test?retryWrites=true&w=majority&appName=signalist-test";

async function withDatabaseEnvironment<T>(
  testUri: string | undefined,
  run: () => Promise<T>,
  atlasOptIn = false,
): Promise<T> {
  const previousTestUri = process.env.MONGODB_TEST_URI;
  const previousIntegrationMode = process.env.SIGNALIST_INTEGRATION_TESTS;
  const previousAtlasOptIn = process.env[ATLAS_TEST_OPT_IN];
  try {
    if (testUri === undefined) delete process.env.MONGODB_TEST_URI;
    else process.env.MONGODB_TEST_URI = testUri;
    process.env.SIGNALIST_INTEGRATION_TESTS = "true";
    if (atlasOptIn) process.env[ATLAS_TEST_OPT_IN] = "true";
    else delete process.env[ATLAS_TEST_OPT_IN];
    return await run();
  } finally {
    if (previousTestUri === undefined) delete process.env.MONGODB_TEST_URI;
    else process.env.MONGODB_TEST_URI = previousTestUri;
    if (previousIntegrationMode === undefined) delete process.env.SIGNALIST_INTEGRATION_TESTS;
    else process.env.SIGNALIST_INTEGRATION_TESTS = previousIntegrationMode;
    if (previousAtlasOptIn === undefined) delete process.env[ATLAS_TEST_OPT_IN];
    else process.env[ATLAS_TEST_OPT_IN] = previousAtlasOptIn;
  }
}

function makeTestUri(change: (uri: URL) => void): string {
  const uri = new URL(VALID_TEST_URI);
  change(uri);
  return uri.toString();
}

test("missing test URI fails before Mongoose connect", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  await withDatabaseEnvironment(undefined, async () => {
    await assert.rejects(connectToTestDatabase(), /MONGODB_TEST_URI/);
  });
  assert.equal(connect.mock.callCount(), 0);
});

test("blank and malformed test URIs fail before connecting", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  for (const value of ["", " \t ", "not a MongoDB URI", "mongodb://user:secret@/"]) {
    await withDatabaseEnvironment(value, async () => {
      await assert.rejects(connectToTestDatabase(), /MONGODB_TEST_URI/);
    });
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("a URI targeting a different database is rejected before connecting", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  await withDatabaseEnvironment("mongodb://user:secret@localhost:27017/signalist_dev", async () => {
    await assert.rejects(connectToTestDatabase(), /signalist_test/);
  });
  assert.equal(connect.mock.callCount(), 0);
});

test("database override and routing query options are rejected", () => {
  for (const option of ["dbName=signalist_dev", "database=signalist_dev", "authSource=admin", "proxyHost=localhost"]) {
    assert.throws(() => validateTestMongoUri(`mongodb://localhost:27017/signalist_test?${option}`), /signalist_test/);
  }
});

test("rejects encoded test database paths before connecting", async (t) => {
  const encodedTestUri = makeTestUri((uri) => { uri.pathname = "/signalist%5Ftest"; });
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  await withDatabaseEnvironment(encodedTestUri, async () => {
    await assert.rejects(connectToTestDatabase(), /signalist_test/);
  });
  assert.equal(connect.mock.callCount(), 0);
});

test("rejects encoded, conflicting, duplicate, and fragment database selections before connecting", async (t) => {
  const conflictingOptions = new URL(VALID_TEST_URI);
  conflictingOptions.searchParams.append("dbName", "signalist_test");
  conflictingOptions.searchParams.append("DBNAME", "signalist");

  const duplicateRoutingOptions = new URL(VALID_TEST_URI);
  duplicateRoutingOptions.searchParams.append("authSource", "signalist_test");
  duplicateRoutingOptions.searchParams.append("AUTHSource", "signalist");

  const encodedOptionName = new URL(VALID_TEST_URI);
  encodedOptionName.search = `${encodedOptionName.search}${encodedOptionName.search ? "&" : "?"}%64bname=signalist`;

  const wrongEncodedDatabasePath = makeTestUri((uri) => {
    uri.pathname = "/%73ignalist";
  });
  const conflictingDatabasePath = makeTestUri((uri) => {
    uri.pathname = "/signalist";
    uri.searchParams.append("dbName", "signalist_test");
  });
  const fragmentUri = makeTestUri((uri) => {
    uri.hash = "signalist";
  });

  const invalidUris = [
    wrongEncodedDatabasePath,
    conflictingDatabasePath,
    conflictingOptions.toString(),
    duplicateRoutingOptions.toString(),
    encodedOptionName.toString(),
    fragmentUri,
    `${VALID_TEST_URI}#`,
  ];
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);

  for (const uri of invalidUris) {
    await withDatabaseEnvironment(uri, async () => {
      await assert.rejects(connectToTestDatabase(), /MONGODB_TEST_URI/);
    });
  }

  assert.equal(connect.mock.callCount(), 0);
});

test("rejects external, SRV, multi-host, and unspecified database targets", async () => {
  const unsafeUris = [
    "mongodb://db.example.test:27017/signalist_test?replicaSet=rs0",
    "mongodb+srv://cluster.example.test/signalist_test?replicaSet=rs0",
    "mongodb://127.0.0.1:27017,127.0.0.2:27017/signalist_test?replicaSet=rs0",
    "mongodb://127.0.0.1:27017/?replicaSet=rs0",
    "mongodb://127.0.0.1:27017/signalist%5Ftest?replicaSet=rs0",
    "mongodb://192.168.1.10:27017/signalist_test?replicaSet=rs0",
  ];
  for (const uri of unsafeUris) assert.throws(() => validateTestMongoUri(uri), /signalist_test/);
  assert.equal(validateTestMongoUri("mongodb://localhost:27017/signalist_test?replicaSet=rs0"), "mongodb://localhost:27017/signalist_test?replicaSet=rs0");
  assert.equal(validateTestMongoUri("mongodb://[::1]:27017/signalist_test?replicaSet=rs0"), "mongodb://[::1]:27017/signalist_test?replicaSet=rs0");
});

test("Atlas SRV URI requires explicit opt-in and the exact database", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  await withDatabaseEnvironment(VALID_ATLAS_URI, async () => {
    await assert.rejects(connectToTestDatabase(), /signalist_test/);
  });
  await withDatabaseEnvironment(VALID_ATLAS_URI, async () => {
    assert.equal(validateTestMongoUri(VALID_ATLAS_URI), VALID_ATLAS_URI);
  }, true);
  await withDatabaseEnvironment(VALID_ATLAS_URI.replace("signalist_test", "signalist_other"), async () => {
    await assert.rejects(connectToTestDatabase(), /signalist_test/);
  }, true);
  assert.equal(connect.mock.callCount(), 0);
});

test("Atlas opt-in does not allow missing, malformed, or pathless URIs", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  for (const uri of [undefined, "not a MongoDB URI", "mongodb+srv://cluster0.example.mongodb.net"]) {
    await withDatabaseEnvironment(uri, async () => {
      await assert.rejects(connectToTestDatabase(), /signalist_test/);
    }, true);
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("Atlas URI cannot reuse the development target across query variants or dbName overrides", async () => {
  const previousDevelopmentUri = process.env.MONGODB_URI;
  try {
    const developmentUris = [
      "mongodb+srv://different-user:secret@cluster0.example.mongodb.net/signalist_test?appName=dev&retryWrites=true&w=majority",
      "mongodb+srv://different-user:secret@cluster0.example.mongodb.net/?dbName=signalist_test",
      "mongodb+srv://different-user:secret@cluster0.example.mongodb.net/signalist%5Ftest",
    ];
    for (const developmentUri of developmentUris) {
      process.env.MONGODB_URI = developmentUri;
      await withDatabaseEnvironment(VALID_ATLAS_URI, async () => {
        assert.throws(() => validateTestMongoUri(VALID_ATLAS_URI), /signalist_test/);
      }, true);
    }
  } finally {
    if (previousDevelopmentUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousDevelopmentUri;
  }
});

test("Atlas validation errors do not expose credentials or hostname", async () => {
  await withDatabaseEnvironment("mongodb+srv://atlas-user:atlas%40password@cluster0.example.mongodb.net/signalist_prod", async () => {
    assert.throws(() => validateTestMongoUri(process.env.MONGODB_TEST_URI), (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /signalist_test/);
      assert.doesNotMatch(error.message, /atlas-user|atlas%40password|cluster0\.example|signalist_prod/);
      return true;
    });
  }, true);
});

test("local loopback replica-set URI remains valid without Atlas opt-in", () => {
  const previousDevelopmentUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = "mongodb://dev-user:dev-password@localhost:27017/signalist_dev";
  try {
    assert.equal(validateTestMongoUri(VALID_TEST_URI), VALID_TEST_URI);
  } finally {
    if (previousDevelopmentUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousDevelopmentUri;
  }
});

test("valid URI is connected with the explicit test database name", async (t) => {
  let capturedUri = "";
  let capturedOptions: unknown;
  const connect = t.mock.method(mongoose, "connect", async (uri, options) => {
    capturedUri = uri;
    capturedOptions = options;
    return mongoose;
  });

  await withDatabaseEnvironment(VALID_TEST_URI, async () => {
    assert.strictEqual(await connectToTestDatabase(), mongoose);
  });

  assert.equal(connect.mock.callCount(), 1);
  assert.equal(capturedUri, VALID_TEST_URI);
  assert.deepEqual(capturedOptions, { dbName: TEST_DATABASE_NAME, bufferCommands: false });
});

test("integration database access requires the explicit test-run marker", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  const previousIntegrationMode = process.env.SIGNALIST_INTEGRATION_TESTS;
  delete process.env.SIGNALIST_INTEGRATION_TESTS;
  try {
    await withDatabaseEnvironment(VALID_TEST_URI, async () => {
      delete process.env.SIGNALIST_INTEGRATION_TESTS;
      await assert.rejects(connectToTestDatabase(), /explicit integration-test runner/);
    });
  } finally {
    if (previousIntegrationMode === undefined) delete process.env.SIGNALIST_INTEGRATION_TESTS;
    else process.env.SIGNALIST_INTEGRATION_TESTS = previousIntegrationMode;
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("development URI is never used as a fallback", async (t) => {
  const previousDevelopmentUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = "mongodb://dev-user:dev-password@localhost:27017/signalist_dev";
  const connect = t.mock.method(mongoose, "connect", async () => mongoose);
  try {
    await withDatabaseEnvironment(undefined, async () => {
      await assert.rejects(connectToTestDatabase(), /MONGODB_TEST_URI/);
    });
    assert.equal(connect.mock.callCount(), 0);
  } finally {
    if (previousDevelopmentUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousDevelopmentUri;
  }
});

test("connection and URI validation errors do not expose credentials", async (t) => {
  const connect = t.mock.method(mongoose, "connect", async () => {
    throw new Error("connection failed for mongodb://test-user:test-password@private.example/signalist_test");
  });

  await withDatabaseEnvironment(VALID_TEST_URI, async () => {
    await assert.rejects(connectToTestDatabase(), (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error.message, "Test database connection failed.");
      assert.doesNotMatch(error.message, /test-user|test-password|private\.example/);
      return true;
    });
  });
  assert.equal(connect.mock.callCount(), 1);

  await assert.rejects(
    Promise.resolve().then(() => validateTestMongoUri("mongodb://secret-user:secret-password@/signalist_prod")),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.doesNotMatch(error.message, /secret-user|secret-password|signalist_prod/);
      return true;
    },
  );
});

test("classifies replica-set transaction readiness conservatively", () => {
  const localSingleNodeReplicaSet = {
    setName: "rs0",
    hosts: ["127.0.0.1:27018"],
    me: "127.0.0.1:27018",
    logicalSessionTimeoutMinutes: 30,
    isWritablePrimary: true,
    maxWireVersion: 17,
  };
  assert.deepEqual(
    classifyTestDatabaseTopology(localSingleNodeReplicaSet),
    { kind: "ready", replicaSetName: "rs0", maxWireVersion: 17 },
  );
  assert.deepEqual(classifyTestDatabaseTopology({ isWritablePrimary: true }), {
    kind: "not_ready",
    reason: "not_replica_set",
  });
  assert.deepEqual(classifyTestDatabaseTopology({ ...localSingleNodeReplicaSet, logicalSessionTimeoutMinutes: undefined }), {
    kind: "not_ready",
    reason: "logical_sessions_unavailable",
  });
  assert.deepEqual(classifyTestDatabaseTopology({ ...localSingleNodeReplicaSet, isWritablePrimary: false }), {
    kind: "not_ready",
    reason: "no_writable_primary",
  });
  assert.deepEqual(classifyTestDatabaseTopology({ ...localSingleNodeReplicaSet, maxWireVersion: 6 }), {
    kind: "not_ready",
    reason: "wire_version_too_old",
  });
  assert.deepEqual(classifyTestDatabaseTopology(null), {
    kind: "not_ready",
    reason: "invalid_topology_response",
  });
  assert.deepEqual(classifyTestDatabaseTopology({
    ...localSingleNodeReplicaSet,
    hosts: ["mongo.example.test:27017"],
    me: "mongo.example.test:27017",
  }), {
    kind: "not_ready",
    reason: "not_single_node_local_replica_set",
  });
  assert.deepEqual(classifyTestDatabaseTopology({
    ...localSingleNodeReplicaSet,
    hosts: ["127.0.0.1:27018", "127.0.0.2:27018"],
  }), {
    kind: "not_ready",
    reason: "not_single_node_local_replica_set",
  });
});

test("classifies Atlas replica-set and router readiness without weakening local checks", () => {
  const atlasReplicaSet = {
    setName: "atlas-rs",
    hosts: [
      "cluster0-shard-00-00.example.mongodb.net:27017",
      "cluster0-shard-00-01.example.mongodb.net:27017",
      "cluster0-shard-00-02.example.mongodb.net:27017",
    ],
    me: "cluster0-shard-00-00.example.mongodb.net:27017",
    logicalSessionTimeoutMinutes: 30,
    isWritablePrimary: true,
    maxWireVersion: 17,
  };
  assert.deepEqual(classifyTestDatabaseTopology(atlasReplicaSet, "atlas"), {
    kind: "ready",
    replicaSetName: "atlas-rs",
    maxWireVersion: 17,
  });
  assert.deepEqual(classifyTestDatabaseTopology({
    msg: "isdbgrid",
    logicalSessionTimeoutMinutes: 30,
    isWritablePrimary: true,
    maxWireVersion: 17,
  }, "atlas"), {
    kind: "ready",
    topology: "router",
    maxWireVersion: 17,
  });
  assert.deepEqual(classifyTestDatabaseTopology({
    ...atlasReplicaSet,
    hosts: ["db.example.test:27017"],
    me: "db.example.test:27017",
  }, "atlas"), {
    kind: "not_ready",
    reason: "atlas_topology_not_verified",
  });
});

test("database reset requires explicit mode and a validated integration connection", async () => {
  const previousIntegrationMode = process.env.SIGNALIST_INTEGRATION_TESTS;
  delete process.env.SIGNALIST_INTEGRATION_TESTS;
  try {
    await assert.rejects(resetTestDatabase(), /explicit integration-test runner/);
    process.env.SIGNALIST_INTEGRATION_TESTS = "true";
    await assert.rejects(resetTestDatabase(), /validated integration-test database connection/);
  } finally {
    if (previousIntegrationMode === undefined) delete process.env.SIGNALIST_INTEGRATION_TESTS;
    else process.env.SIGNALIST_INTEGRATION_TESTS = previousIntegrationMode;
  }
});

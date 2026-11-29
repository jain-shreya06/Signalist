import assert from "node:assert/strict";
import test from "node:test";
import type { ClientSession } from "mongoose";
import {
  createMongoTransactionBoundary,
  assertMongoTransactionSupport,
  MongoTransactionError,
  registerAfterMongoCommit,
  type MongoTransactionTopology,
} from "../server/src/services/mongo-transaction.service.ts";

const REPLICA_SET_TOPOLOGY: MongoTransactionTopology = {
  kind: "replica_set",
  supportsLogicalSessions: true,
  maxWireVersion: 21,
  writablePrimary: true,
};

function createBoundary(session: Record<string, unknown>, changes: {
  enabled?: boolean;
  connected?: boolean;
  topology?: MongoTransactionTopology;
  topologyFailure?: boolean;
  sessionFailure?: boolean;
} = {}) {
  let inspected = 0;
  let sessionsStarted = 0;
  const boundary = createMongoTransactionBoundary({
    transactionsExplicitlyEnabled: () => changes.enabled ?? true,
    isConnected: () => changes.connected ?? true,
    inspectTopology: async () => {
      inspected += 1;
      if (changes.topologyFailure) throw new Error("private topology detail");
      return changes.topology ?? REPLICA_SET_TOPOLOGY;
    },
    startSession: async () => {
      sessionsStarted += 1;
      if (changes.sessionFailure) throw new Error("private session detail");
      return session as unknown as ClientSession;
    },
  });
  return { boundary, get inspected() { return inspected; }, get sessionsStarted() { return sessionsStarted; } };
}

function fakeSession(
  withTransaction: (callback: (session: ClientSession) => Promise<unknown>) => Promise<unknown>,
) {
  const calls = { transaction: 0, ended: 0 };
  const session = {
    inTransaction() {
      return true;
    },
    async withTransaction(callback: (session: ClientSession) => Promise<unknown>) {
      calls.transaction += 1;
      return withTransaction(callback);
    },
    async endSession() {
      calls.ended += 1;
    },
  };
  return { session, calls };
}

async function assertTransactionCode(
  promise: Promise<unknown>,
  code: MongoTransactionError["code"],
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert(error instanceof MongoTransactionError);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /private|mongodb:\/\//i);
    return true;
  });
}

test("a supported, explicitly enabled transaction returns only after withTransaction resolves", async () => {
  const { session, calls } = fakeSession(async (callback) => ({
    committed: await callback(session as unknown as ClientSession),
  }));
  const { boundary } = createBoundary(session);
  const result = await boundary(async (activeSession) => {
    assert.equal(activeSession, session);
    return "committed-result";
  });
  assert.deepEqual(result, { committed: "committed-result" });
  assert.equal(calls.transaction, 1);
  assert.equal(calls.ended, 1);
});

test("callback failure aborts and returns a sanitized typed error", async () => {
  const callbackError = new Error("sensitive document data");
  let aborted = false;
  const { session } = fakeSession(async (callback) => {
    try {
      await callback(session as unknown as ClientSession);
    } catch {
      aborted = true;
      throw callbackError;
    }
  });
  const { boundary } = createBoundary(session);
  await assertTransactionCode(boundary(async () => { throw callbackError; }), "transaction_aborted");
  assert.equal(aborted, true);
});

test("unsupported or unknown topology fails closed before starting a session", async () => {
  for (const topology of [
    { ...REPLICA_SET_TOPOLOGY, kind: "standalone" as const },
    { ...REPLICA_SET_TOPOLOGY, kind: "unknown" as const },
    { ...REPLICA_SET_TOPOLOGY, supportsLogicalSessions: false },
    { ...REPLICA_SET_TOPOLOGY, maxWireVersion: 6 },
  ]) {
    const { session } = fakeSession(async () => "must-not-run");
    const fixture = createBoundary(session, { topology });
    let operationCalls = 0;
    await assertTransactionCode(fixture.boundary(async () => {
      operationCalls += 1;
      return "unsafe";
    }), "transaction_unsupported");
    assert.equal(fixture.sessionsStarted, 0);
    assert.equal(operationCalls, 0);
  }
});

test("startup transaction preflight rejects unsupported topology without opening a session", async () => {
  let sessionsStarted = 0;
  await assertTransactionCode(
    assertMongoTransactionSupport({
      transactionsExplicitlyEnabled: () => true,
      isConnected: () => true,
      inspectTopology: async () => ({ ...REPLICA_SET_TOPOLOGY, kind: "standalone" }),
      startSession: async () => {
        sessionsStarted += 1;
        throw new Error("session should not be opened");
      },
    }),
    "transaction_unsupported",
  );
  assert.equal(sessionsStarted, 0);
});

test("sharded transaction topology uses its higher minimum wire version", async () => {
  const { session } = fakeSession(async (callback) => callback(session as unknown as ClientSession));
  const { boundary } = createBoundary(session, {
    topology: { ...REPLICA_SET_TOPOLOGY, kind: "sharded", maxWireVersion: 7 },
  });
  await assertTransactionCode(boundary(async () => "not-committed"), "transaction_unsupported");
});

test("transaction opt-in is required and unavailable connection or probe fails closed", async () => {
  const { session } = fakeSession(async () => "must-not-run");
  const disabled = createBoundary(session, { enabled: false });
  await assertTransactionCode(disabled.boundary(async () => "unsafe"), "transaction_unsupported");
  assert.equal(disabled.inspected, 0);

  const disconnected = createBoundary(session, { connected: false });
  await assertTransactionCode(disconnected.boundary(async () => "unsafe"), "transaction_unavailable");
  assert.equal(disconnected.inspected, 0);

  const failedProbe = createBoundary(session, { topologyFailure: true });
  await assertTransactionCode(failedProbe.boundary(async () => "unsafe"), "transaction_unavailable");

  const failedSession = createBoundary(session, { sessionFailure: true });
  await assertTransactionCode(failedSession.boundary(async () => "unsafe"), "transaction_unavailable");
});

test("every operation in the callback can receive the exact same ClientSession", async () => {
  const { session } = fakeSession(async (callback) => callback(session as unknown as ClientSession));
  const { boundary } = createBoundary(session);
  const observedSessions: unknown[] = [];
  await boundary(async (activeSession) => {
    observedSessions.push(activeSession);
    observedSessions.push(activeSession);
  });
  assert.equal(observedSessions.length, 2);
  assert.equal(observedSessions[0], session);
  assert.equal(observedSessions[1], session);
});

test("commit failures are never reported as a successful operation", async () => {
  const commitError = new Error("private server response");
  const { session, calls } = fakeSession(async (callback) => {
    await callback(session as unknown as ClientSession);
    throw commitError;
  });
  const { boundary } = createBoundary(session);
  await assertTransactionCode(boundary(async () => "would-have-been-result"), "transaction_commit_failed");
  assert.equal(calls.transaction, 1);
});

test("unknown commit outcomes remain explicitly uncertain for idempotency reconciliation", async () => {
  const unknownCommit = Object.assign(new Error("private server response"), {
    hasErrorLabel: (label: string) => label === "UnknownTransactionCommitResult",
  });
  const { session } = fakeSession(async (callback) => {
    await callback(session as unknown as ClientSession);
    throw unknownCommit;
  });
  const { boundary } = createBoundary(session);
  await assertTransactionCode(boundary(async () => "not-confirmed"), "transaction_commit_unknown");
});

test("transaction callback retry behavior is explicit and returns only the successful attempt", async () => {
  let callbackAttempts = 0;
  const { session } = fakeSession(async (callback) => {
    await callback(session as unknown as ClientSession);
    return callback(session as unknown as ClientSession);
  });
  const { boundary } = createBoundary(session);
  const result = await boundary(async () => {
    callbackAttempts += 1;
    return `attempt-${callbackAttempts}`;
  });
  assert.equal(callbackAttempts, 2);
  assert.equal(result, "attempt-2");
});

test("transaction failure never falls back to running the callback outside withTransaction", async () => {
  let calls = 0;
  const { session } = fakeSession(async () => { throw new Error("private transaction failure"); });
  const { boundary } = createBoundary(session);
  await assertTransactionCode(boundary(async () => {
    calls += 1;
    return "unsafe";
  }), "transaction_unavailable");
  assert.equal(calls, 0);
});

test("after-commit handlers run only after a successful transaction and session cleanup", async () => {
  let transactionResolved = false;
  let sessionEnded = false;
  let published = 0;
  let rawSession: Record<string, unknown>;
  rawSession = {
    inTransaction: () => true,
    async withTransaction(callback: (session: ClientSession) => Promise<unknown>) {
      const result = await callback(rawSession as unknown as ClientSession);
      transactionResolved = true;
      return result;
    },
    async endSession() {
      sessionEnded = true;
    },
  };
  const { boundary } = createBoundary(rawSession);

  const result = await boundary(async (session) => {
    registerAfterMongoCommit(session, "user-a:source-a", () => {
      assert.equal(transactionResolved, true);
      assert.equal(sessionEnded, true);
      published += 1;
    });
    return "committed";
  });

  assert.equal(result, "committed");
  assert.equal(published, 1);
});

test("after-commit handlers are discarded on commit failure and replaced on callback retry", async () => {
  const commitError = new Error("private commit failure");
  let failedPublication = 0;
  let failedSession: Record<string, unknown>;
  failedSession = {
    inTransaction: () => true,
    async withTransaction(callback: (session: ClientSession) => Promise<unknown>) {
      await callback(failedSession as unknown as ClientSession);
      throw commitError;
    },
    async endSession() {},
  };
  const failedBoundary = createBoundary(failedSession).boundary;
  await assertTransactionCode(failedBoundary(async (session) => {
    registerAfterMongoCommit(session, "user-a:source-a", () => { failedPublication += 1; });
  }), "transaction_commit_failed");
  assert.equal(failedPublication, 0);

  let attempts = 0;
  let successfulPublications = 0;
  let retrySession: Record<string, unknown>;
  retrySession = {
    inTransaction: () => true,
    async withTransaction(callback: (session: ClientSession) => Promise<unknown>) {
      await callback(retrySession as unknown as ClientSession);
      return callback(retrySession as unknown as ClientSession);
    },
    async endSession() {},
  };
  const retryBoundary = createBoundary(retrySession).boundary;
  await retryBoundary(async (session) => {
    attempts += 1;
    registerAfterMongoCommit(session, "user-a:source-a", () => { successfulPublications += 1; });
  });
  assert.equal(attempts, 2);
  assert.equal(successfulPublications, 1);
});
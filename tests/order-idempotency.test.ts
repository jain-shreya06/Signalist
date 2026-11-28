import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createMarketOrderRequestFingerprint,
  IDEMPOTENCY_KEY_HEADER,
  isValidIdempotencyKey,
} from "../server/src/domain/order-idempotency.ts";
import { validateMarketOrderRequest } from "../server/src/domain/market-order-request.ts";
import {
  OrderIdempotencySchema,
  type IdempotencyFinalState,
  type NewOrderIdempotencyRecord,
  type OrderIdempotencyRecord,
} from "../server/src/models/order-idempotency.model.ts";
import {
  createOrderIdempotencyService,
  type IdempotencyClaim,
} from "../server/src/services/order-idempotency.service.ts";

const KEY = "request-key-000001";
const CLAIM_CREATED_AT = new Date("2026-02-01T10:00:00.000Z");
const CLAIM_FINALIZED_AT = new Date("2026-02-01T10:05:00.000Z");
const REQUEST = validateMarketOrderRequest({
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "MARKET",
  quantity: 3,
});
assert.equal(REQUEST.success, true);
const VALID_REQUEST = REQUEST.success ? REQUEST.request : neverRequest();

function neverRequest(): never {
  throw new Error("Test request is invalid.");
}

function duplicateKeyError() {
  return { code: 11000, keyPattern: { userId: 1, idempotencyKey: 1 } };
}

class MemoryIdempotencyRepository {
  readonly records = new Map<string, OrderIdempotencyRecord>();
  ensureCalls = 0;
  failEnsure = false;
  failCreate = false;
  failFind = false;
  createCalls = 0;
  finalizeCalls = 0;

  async ensureIndexes(): Promise<void> {
    this.ensureCalls += 1;
    if (this.failEnsure) throw new Error("private persistence detail");
  }

  private identity(userId: string, key: string): string {
    return `${userId}\u0000${key}`;
  }

  async create(input: NewOrderIdempotencyRecord): Promise<OrderIdempotencyRecord> {
    this.createCalls += 1;
    if (this.failCreate) throw new Error("private persistence detail");
    const identity = this.identity(input.userId, input.idempotencyKey);
    if (this.records.has(identity)) throw duplicateKeyError();
    const record = {
      ...input,
      recordId: `record-${this.createCalls}`,
      status: "in_progress" as const,
      finalizedAt: null,
      createdAt: new Date(CLAIM_CREATED_AT),
      updatedAt: new Date(CLAIM_CREATED_AT),
    };
    this.records.set(identity, record);
    return record;
  }

  async findByIdentity(userId: string, key: string): Promise<OrderIdempotencyRecord | null> {
    if (this.failFind) throw new Error("private persistence detail");
    return this.records.get(this.identity(userId, key)) ?? null;
  }

  async finalize(
    claim: Pick<IdempotencyClaim, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    finalState: IdempotencyFinalState,
  ): Promise<boolean> {
    this.finalizeCalls += 1;
    const identity = this.identity(claim.userId, KEY);
    const record = this.records.get(identity);
    if (
      !record ||
      record.recordId !== claim.recordId ||
      record.requestFingerprint !== claim.requestFingerprint ||
      record.attemptToken !== claim.attemptToken ||
      record.status !== "in_progress"
    ) return false;
    this.records.set(identity, {
      ...record,
      ...finalState,
      finalizedAt: new Date(CLAIM_FINALIZED_AT),
      updatedAt: new Date(CLAIM_FINALIZED_AT),
    });
    return true;
  }

  async reclaim(
    record: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "idempotencyKey" | "requestFingerprint" | "attemptToken">,
    attemptToken: string,
    leaseExpiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    const identity = this.identity(record.userId, record.idempotencyKey);
    const current = this.records.get(identity);
    if (!current || current.recordId !== record.recordId || current.status !== "in_progress" ||
      current.attemptToken !== record.attemptToken || !current.leaseExpiresAt || current.leaseExpiresAt > now) return false;
    this.records.set(identity, { ...current, attemptToken, leaseExpiresAt });
    return true;
  }

  async renew(
    claim: Pick<IdempotencyClaim, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    leaseExpiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    const identity = this.identity(claim.userId, KEY);
    const current = this.records.get(identity);
    if (!current || current.recordId !== claim.recordId || current.status !== "in_progress" ||
      current.attemptToken !== claim.attemptToken || !current.leaseExpiresAt || current.leaseExpiresAt <= now) return false;
    this.records.set(identity, { ...current, leaseExpiresAt });
    return true;
  }

  async makeRetryable(
    claim: Pick<IdempotencyClaim, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    now: Date,
  ): Promise<boolean> {
    const identity = this.identity(claim.userId, KEY);
    const current = this.records.get(identity);
    if (!current || current.recordId !== claim.recordId || current.status !== "in_progress" ||
      current.attemptToken !== claim.attemptToken) return false;
    this.records.set(identity, { ...current, leaseExpiresAt: now });
    return true;
  }

  async markUncertain(
    claim: Pick<IdempotencyClaim, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    _now: Date,
  ): Promise<boolean> {
    const identity = this.identity(claim.userId, KEY);
    const current = this.records.get(identity);
    if (!current || current.recordId !== claim.recordId || current.status !== "in_progress" ||
      current.attemptToken !== claim.attemptToken) return false;
    this.records.set(identity, { ...current, status: "uncertain", leaseExpiresAt: null });
    return true;
  }
}

function setup(repository = new MemoryIdempotencyRepository()) {
  let now = new Date(CLAIM_CREATED_AT);
  return {
    repository,
    service: createOrderIdempotencyService({
      repository,
      now: () => new Date(now),
      leaseMilliseconds: 1_000,
      heartbeatMilliseconds: 200,
    }),
    setNow(value: Date) { now = new Date(value); },
  };
}

test("uses a bounded strict Idempotency-Key header format", () => {
  assert.equal(IDEMPOTENCY_KEY_HEADER, "Idempotency-Key");
  assert.equal(isValidIdempotencyKey(KEY), true);
  for (const key of [undefined, "", "short", "x".repeat(129), "invalid key value", "key/with/slash!!!"]) {
    assert.equal(isValidIdempotencyKey(key), false);
  }
});

test("fingerprint is stable and binds authenticated identity and every canonical order field", () => {
  const original = createMarketOrderRequestFingerprint("auth-user-a", VALID_REQUEST);
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(createMarketOrderRequestFingerprint("auth-user-a", VALID_REQUEST), original);
  assert.notEqual(createMarketOrderRequestFingerprint("auth-user-b", VALID_REQUEST), original);
  assert.equal(
    original,
    createHash("sha256")
      .update(JSON.stringify({
        version: 1,
        userId: "auth-user-a",
        exchange: "NSE",
        symbol: "RELIANCE",
        side: "BUY",
        orderType: "MARKET",
        quantity: 3,
      }))
      .digest("hex"),
  );

  for (const change of [
    { exchange: "BSE" },
    { symbol: "TCS" },
    { side: "SELL" },
    { quantity: 4 },
  ]) {
    const validation = validateMarketOrderRequest({
      exchange: "NSE",
      symbol: "RELIANCE",
      side: "BUY",
      orderType: "MARKET",
      quantity: 3,
      ...change,
    });
    assert.equal(validation.success, true);
    if (validation.success) {
      assert.notEqual(createMarketOrderRequestFingerprint("auth-user-a", validation.request), original);
    }
  }
});

test("declares the unique user-and-key index and required persistent claim fields", () => {
  const index = OrderIdempotencySchema.indexes().find(([, options]) =>
    options.name === "uniq_order_idempotency_user_key",
  );
  assert.ok(index);
  assert.deepEqual(index[0], { userId: 1, idempotencyKey: 1 });
  assert.equal(index[1].unique, true);
  assert.equal(OrderIdempotencySchema.options.collection, "order_idempotency");
  assert.ok(OrderIdempotencySchema.path("attemptToken"));
  assert.ok(OrderIdempotencySchema.path("leaseExpiresAt"));
});

test("persists a new claim and confirms index initialization before claiming", async () => {
  const { repository, service } = setup();
  const result = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(result.kind, "claimed");
  assert.equal(repository.ensureCalls, 1);
  assert.equal(repository.createCalls, 1);
});

test("invalid key, authenticated user, and request never reach persistence", async () => {
  const { repository, service } = setup();
  assert.deepEqual(await service.claim("auth-user-a", undefined, VALID_REQUEST), {
    kind: "invalid_idempotency_key",
  });
  assert.deepEqual(await service.claim(" ", KEY, VALID_REQUEST), {
    kind: "invalid_authenticated_user",
  });
  assert.deepEqual(await service.claim("auth-user-a", KEY, { ...VALID_REQUEST, quantity: 0 }), {
    kind: "invalid_market_order_request",
  });
  assert.equal(repository.ensureCalls, 0);
  assert.equal(repository.createCalls, 0);
});

test("same key and fingerprint while in progress returns an in-progress result", async () => {
  const { service } = setup();
  assert.equal((await service.claim("auth-user-a", KEY, VALID_REQUEST)).kind, "claimed");
  assert.deepEqual(await service.claim("auth-user-a", KEY, VALID_REQUEST), {
    kind: "in_progress",
    source: "existing_record",
  });
});

test("claim inspection is read-only, scoped, timestamped, and omits the raw idempotency key", async () => {
  const { repository, service } = setup();
  await service.claim("auth-user-a", KEY, VALID_REQUEST);
  const before = structuredClone(repository.records);
  const createCalls = repository.createCalls;
  const finalizeCalls = repository.finalizeCalls;
  const ensureCalls = repository.ensureCalls;

  const inspected = await service.inspect("auth-user-a", KEY);
  assert.equal(inspected.kind, "found");
  if (inspected.kind !== "found") return;
  assert.equal(inspected.claim.userId, "auth-user-a");
  assert.equal(inspected.claim.status, "in_progress");
  assert.equal(inspected.claim.createdAt?.toISOString(), CLAIM_CREATED_AT.toISOString());
  assert.equal(inspected.claim.updatedAt?.toISOString(), CLAIM_CREATED_AT.toISOString());
  assert.equal(inspected.claim.finalizedAt, null);
  assert.equal("idempotencyKey" in inspected.claim, false);
  assert.equal(JSON.stringify(inspected).includes(KEY), false);

  assert.deepEqual(repository.records, before);
  assert.equal(repository.createCalls, createCalls);
  assert.equal(repository.finalizeCalls, finalizeCalls);
  assert.equal(repository.ensureCalls, ensureCalls);
  assert.deepEqual(await service.inspect("auth-user-b", KEY), { kind: "not_found" });
  assert.deepEqual(await service.inspect("auth-user-a", "invalid key"), { kind: "invalid_identity" });
  assert.deepEqual(repository.records, before);
});

test("claim inspection preserves finalized state metadata without changing it", async () => {
  const { repository, service } = setup();
  const result = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(result.kind, "claimed");
  if (result.kind !== "claimed") return;
  assert.deepEqual(await service.markRejected(result.claim, "market_closed"), { kind: "finalized" });
  const before = structuredClone(repository.records);

  const inspected = await service.inspect("auth-user-a", KEY);
  assert.equal(inspected.kind, "found");
  if (inspected.kind !== "found") return;
  assert.equal(inspected.claim.status, "rejected");
  assert.equal(inspected.claim.rejectionCode, "market_closed");
  assert.equal(inspected.claim.createdAt?.toISOString(), CLAIM_CREATED_AT.toISOString());
  assert.equal(inspected.claim.updatedAt?.toISOString(), CLAIM_FINALIZED_AT.toISOString());
  assert.equal(inspected.claim.finalizedAt?.toISOString(), CLAIM_FINALIZED_AT.toISOString());
  assert.deepEqual(repository.records, before);
  assert.equal(repository.finalizeCalls, 1);
});

test("same key and fingerprint after completion replays the stored reference", async () => {
  const { service } = setup();
  const claim = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(claim.kind, "claimed");
  if (claim.kind !== "claimed") return;
  assert.deepEqual(await service.markCompleted(claim.claim, "order-123"), { kind: "finalized" });
  assert.deepEqual(await service.claim("auth-user-a", KEY, VALID_REQUEST), {
    kind: "completed_result_replay",
    source: "existing_record",
    resultReference: "order-123",
  });
});

test("same key and fingerprint after rejection replays the stored rejection", async () => {
  const { service } = setup();
  const claim = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(claim.kind, "claimed");
  if (claim.kind !== "claimed") return;
  assert.deepEqual(await service.markRejected(claim.claim, "market_closed"), { kind: "finalized" });
  assert.deepEqual(await service.claim("auth-user-a", KEY, VALID_REQUEST), {
    kind: "rejected_result_replay",
    source: "existing_record",
    rejectionCode: "market_closed",
  });
});

test("same key with a different canonical request is a stable conflict", async () => {
  const { repository, service } = setup();
  await service.claim("auth-user-a", KEY, VALID_REQUEST);
  const changedRequest = validateMarketOrderRequest({
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "MARKET",
    quantity: 4,
  });
  assert.equal(changedRequest.success, true);
  if (!changedRequest.success) return;
  assert.deepEqual(await service.claim("auth-user-a", KEY, changedRequest.request), {
    kind: "idempotency_conflict",
    source: "existing_record",
  });
  assert.equal(repository.createCalls, 1);
});

test("different keys with the same payload create independent claims", async () => {
  const { service, repository } = setup();
  const first = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  const second = await service.claim("auth-user-a", "request-key-000002", VALID_REQUEST);
  assert.equal(first.kind, "claimed");
  assert.equal(second.kind, "claimed");
  assert.equal(repository.createCalls, 2);
});

test("concurrent same-key claim attempts have one winner and one duplicate-key replay", async () => {
  const { service, repository } = setup();
  const results = await Promise.all([
    service.claim("auth-user-a", KEY, VALID_REQUEST),
    service.claim("auth-user-a", KEY, VALID_REQUEST),
  ]);
  assert.equal(results.filter((result) => result.kind === "claimed").length, 1);
  const duplicateRace = results.find((result) => result.kind === "in_progress");
  assert.deepEqual(duplicateRace, { kind: "in_progress", source: "duplicate_key_race" });
  assert.equal(repository.createCalls, 2);
});

test("duplicate-key errors are reconciled from the persisted scoped record", async () => {
  const { service } = setup();
  await service.claim("auth-user-a", KEY, VALID_REQUEST);
  const result = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(result.kind, "in_progress");
});

test("unreconciled duplicate-key races never return a successful claim", async () => {
  const repository = new MemoryIdempotencyRepository();
  const service = createOrderIdempotencyService({
    repository: {
      ensureIndexes: () => repository.ensureIndexes(),
      create: async () => { throw duplicateKeyError(); },
      findByIdentity: async () => null,
      finalize: (...args) => repository.finalize(...args),
    },
  });
  assert.deepEqual(await service.claim("auth-user-a", KEY, VALID_REQUEST), { kind: "duplicate_key_race" });
});

test("persistence and index failures never produce a successful claim", async () => {
  const failedCreate = new MemoryIdempotencyRepository();
  failedCreate.failCreate = true;
  assert.deepEqual(await setup(failedCreate).service.claim("auth-user-a", KEY, VALID_REQUEST), {
    kind: "persistence_failure",
  });

  const failedIndex = new MemoryIdempotencyRepository();
  failedIndex.failEnsure = true;
  assert.deepEqual(await setup(failedIndex).service.claim("auth-user-a", KEY, VALID_REQUEST), {
    kind: "persistence_failure",
  });
});

test("known rollback or unsupported transaction makes only its own claim safely retryable", async () => {
  for (const outcome of ["known rollback", "unsupported transaction"] as const) {
    const { service, setNow } = setup();
    const first = await service.claim("auth-user-a", KEY, VALID_REQUEST);
    assert.equal(first.kind, "claimed", outcome);
    if (first.kind !== "claimed") continue;

    assert.deepEqual(await service.makeRetryable(first.claim), { kind: "finalized" }, outcome);
    const retry = await service.claim("auth-user-a", KEY, VALID_REQUEST);
    assert.equal(retry.kind, "claimed", outcome);
    if (retry.kind === "claimed") assert.notEqual(retry.claim.attemptToken, first.claim.attemptToken, outcome);
    setNow(new Date(CLAIM_CREATED_AT.getTime() + 2_000));
  }
});

test("an abandoned attempt after process interruption can be reclaimed with a new fencing token", async () => {
  const { service, repository, setNow } = setup();
  const original = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(original.kind, "claimed");
  if (original.kind !== "claimed") return;
  const identity = "auth-user-a\u0000" + KEY;
  setNow(new Date(CLAIM_CREATED_AT.getTime() + 1_001));
  const recovered = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(recovered.kind, "claimed");
  if (recovered.kind !== "claimed") return;
  assert.notEqual(recovered.claim.attemptToken, original.claim.attemptToken);
  assert.deepEqual(await service.markCompleted(original.claim, "stale-order"), { kind: "state_conflict" });
  assert.deepEqual(await service.markCompleted(recovered.claim, "recovered-order"), { kind: "finalized" });
  assert.equal(repository.records.get(identity)?.resultReference, "recovered-order");
});

test("a live heartbeat keeps a request claim owned while another same-key request races", async () => {
  const { service, setNow } = setup();
  const active = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(active.kind, "claimed");
  if (active.kind !== "claimed") return;

  setNow(new Date(CLAIM_CREATED_AT.getTime() + 900));
  assert.equal(await service.renewClaim(active.claim), true);
  setNow(new Date(CLAIM_CREATED_AT.getTime() + 1_000));
  const concurrent = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.deepEqual(concurrent, { kind: "in_progress", source: "existing_record" });
});

test("an unknown transaction outcome is never lease-recovered without proof", async () => {
  const { service, repository, setNow } = setup();
  const claim = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(claim.kind, "claimed");
  if (claim.kind !== "claimed") return;
  assert.deepEqual(await service.markUncertain(claim.claim), { kind: "finalized" });
  setNow(new Date(CLAIM_CREATED_AT.getTime() + 10_000));
  assert.deepEqual(await service.claim("auth-user-a", KEY, VALID_REQUEST), {
    kind: "in_progress",
    source: "existing_record",
  });
  assert.equal(repository.records.get("auth-user-a\u0000" + KEY)?.status, "uncertain");
});

test("a user's key is isolated and does not reveal another user's operation", async () => {
  const { service, repository } = setup();
  await service.claim("auth-user-a", KEY, VALID_REQUEST);
  const result = await service.claim("auth-user-b", KEY, VALID_REQUEST);
  assert.equal(result.kind, "claimed");
  assert.equal(repository.records.size, 2);
});

test("finalization uses the passed session and cannot overwrite a terminal record", async () => {
  const { service, repository } = setup();
  const claim = await service.claim("auth-user-a", KEY, VALID_REQUEST);
  assert.equal(claim.kind, "claimed");
  if (claim.kind !== "claimed") return;
  const session = {} as never;
  let receivedSession: unknown;
  const originalFinalize = repository.finalize.bind(repository);
  repository.finalize = async (...args) => {
    receivedSession = args[2];
    return originalFinalize(...args);
  };
  assert.deepEqual(await service.markCompleted(claim.claim, "order-456", session), { kind: "finalized" });
  assert.equal(receivedSession, session);
  assert.deepEqual(await service.markRejected(claim.claim, "market_closed", session), { kind: "state_conflict" });
});
import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "mongoose";
import { PriceAlert, PriceAlertSchema, type PriceAlertDocument } from "../server/src/models/price-alert.model.ts";
import { createMongoosePriceAlertPersistence } from "../server/src/services/price-alert-persistence.service.ts";
import { validatePriceAlertConfiguration } from "../server/src/domain/price-alert.ts";
import type { NotificationEvent } from "../server/src/domain/notifications.ts";

const NOW = new Date("2026-03-01T10:00:00.000Z");
const ID = "64b000000000000000000001";
const OWNER = "user-a";

function makeDocument(overrides: Record<string, unknown> = {}) {
  return {
    _id: ID,
    userId: OWNER,
    exchange: "NSE",
    symbol: "RELIANCE",
    instrumentKey: "NSE:RELIANCE",
    condition: "ABOVE",
    thresholdPaise: 250_000,
    label: null,
    status: "ACTIVE",
    triggeredAt: null,
    triggeredPricePaise: null,
    idempotencyKey: "price-alert-persist-0001",
    requestFingerprint: "a".repeat(64),
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function query<T>(value: T) {
  const chain = {
    sort(_sort: unknown) { return chain; },
    skip(_skip: number) { return chain; },
    limit(_limit: number) { return chain; },
    lean() { return chain; },
    select(_projection: unknown) { return chain; },
    exec: async () => value,
  };
  return chain;
}

function mockModel(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; filter?: Record<string, unknown>; update?: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const model = {
    create: async () => makeDocument(),
    find(filter: Record<string, unknown>) {
      calls.push({ method: "find", filter });
      return query([makeDocument()]);
    },
    countDocuments(filter: Record<string, unknown>) {
      calls.push({ method: "countDocuments", filter });
      return query(1);
    },
    findOne(filter: Record<string, unknown>) {
      calls.push({ method: "findOne", filter });
      return query(makeDocument());
    },
    findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, options: Record<string, unknown>) {
      calls.push({ method: "findOneAndUpdate", filter, update, options });
      return query(makeDocument({ status: "TRIGGERED", triggeredAt: NOW, triggeredPricePaise: 250_001 }));
    },
    ...overrides,
  };
  return { model: model as unknown as Model<PriceAlertDocument>, calls };
}

function newAlert() {
  const parsed = validatePriceAlertConfiguration({ exchange: "NSE", symbol: "RELIANCE", condition: "ABOVE", thresholdPaise: 250_000 });
  assert.equal(parsed.success, true);
  if (!parsed.success) throw new Error("Expected valid fixture configuration.");
  return {
    userId: OWNER,
    configuration: parsed.configuration,
    idempotencyKey: "price-alert-persist-0001",
    requestFingerprint: "a".repeat(64),
    now: NOW,
  };
}

test("MongoDB alert queries are owner-scoped, filtered, paginated, and stably sorted", async () => {
  const mock = mockModel();
  let indexCalls = 0;
  const persistence = createMongoosePriceAlertPersistence(mock.model, async () => { indexCalls += 1; return []; });
  await persistence.prepare();
  const page = await persistence.listForUser(OWNER, {
    page: 2,
    pageSize: 5,
    offset: 5,
    filters: { status: "ACTIVE", exchange: "NSE", symbol: "RELIANCE" },
  });
  assert.equal(page.totalItems, 1);
  assert.equal(page.items[0]?.instrumentKey, "NSE:RELIANCE");
  assert.deepEqual(mock.calls[0]?.filter, { userId: OWNER, status: "ACTIVE", exchange: "NSE", symbol: "RELIANCE" });
  assert.deepEqual(mock.calls[1]?.filter, mock.calls[0]?.filter);
  assert.equal(indexCalls, 1);

  await persistence.findForUser(OWNER, ID);
  assert.equal(mock.calls[2]?.filter?.userId, OWNER);
  assert.equal(String(mock.calls[2]?.filter?._id), ID);
});

test("trigger persistence uses an owner-, instrument-, and ACTIVE-scoped conditional transition", async () => {
  const mock = mockModel();
  const persistence = createMongoosePriceAlertPersistence(mock.model, async () => []);
  const alert = await persistence.triggerForUserIfActive(OWNER, ID, "NSE:RELIANCE", "ABOVE", 250_000, NOW, 250_001, NOW, NOW);
  assert.equal(alert?.status, "TRIGGERED");
  const call = mock.calls[0];
  assert.equal(call?.filter?.userId, OWNER);
  assert.equal(call?.filter?.instrumentKey, "NSE:RELIANCE");
  assert.equal(call?.filter?.condition, "ABOVE");
  assert.equal(call?.filter?.thresholdPaise, 250_000);
  assert.equal(call?.filter?.updatedAt, NOW);
  assert.equal(call?.filter?.status, "ACTIVE");
  assert.deepEqual(call?.update?.$set, {
    status: "TRIGGERED",
    triggeredAt: NOW,
    triggeredPricePaise: 250_001,
    updatedAt: NOW,
  });
});

test("concurrent idempotent create conflict replays the matching owner request and rejects a different fingerprint", async () => {
  const existing = makeDocument();
  const mock = mockModel({
    async create() { throw Object.assign(new Error("duplicate key"), { code: 11000 }); },
    findOne() { return query(existing); },
  });
  const persistence = createMongoosePriceAlertPersistence(mock.model, async () => []);
  const replay = await persistence.createForUser(newAlert());
  assert.equal(replay.kind, "replayed");
  assert.equal(replay.alert?.id, ID);

  const conflictModel = mockModel({
    async create() { throw Object.assign(new Error("duplicate key"), { code: 11000 }); },
    findOne() { return query(makeDocument({ requestFingerprint: "b".repeat(64) })); },
  });
  const conflictPersistence = createMongoosePriceAlertPersistence(conflictModel.model, async () => []);
  assert.equal((await conflictPersistence.createForUser(newAlert())).kind, "idempotency_conflict");
});

test("uncertain create outcome fails closed when the owner-scoped idempotency lookup is unavailable", async () => {
  let createAttempts = 0;
  const mock = mockModel({
    async create() {
      createAttempts += 1;
      throw new Error("write outcome unknown");
    },
    findOne() {
      return {
        select() { return this; },
        lean() { return this; },
        async exec() { throw new Error("lookup unavailable"); },
      };
    },
  });
  const persistence = createMongoosePriceAlertPersistence(mock.model, async () => []);
  await assert.rejects(() => persistence.createForUser(newAlert()), /write outcome unknown/);
  assert.equal(createAttempts, 1);
});

test("model validation rejects mismatched canonical identity and fabricated trigger metadata", async () => {
  const base = {
    userId: OWNER,
    exchange: "NSE",
    symbol: "RELIANCE",
    instrumentKey: "NSE:RELIANCE",
    condition: "ABOVE",
    thresholdPaise: 250_000,
    label: null,
    status: "ACTIVE",
    triggeredAt: null,
    triggeredPricePaise: null,
    idempotencyKey: "price-alert-model-0001",
    requestFingerprint: "a".repeat(64),
  };
  await new PriceAlert(base).validate();
  await assert.rejects(() => new PriceAlert({ ...base, instrumentKey: "BSE:RELIANCE" }).validate());
  await assert.rejects(() => new PriceAlert({ ...base, triggeredPricePaise: 250_000 }).validate());
});

test("alert model declares only owner-scoped history, filter, and idempotency indexes", () => {
  const names = PriceAlertSchema.indexes().map(([, options]) => options.name);
  assert.deepEqual(names, [
    "uniq_price_alerts_user_idempotencyKey",
    "idx_price_alerts_user_createdAt_id",
    "idx_price_alerts_user_status_createdAt_id",
    "idx_price_alerts_user_exchange_symbol",
  ]);
  const instrumentIndex = PriceAlertSchema.indexes().find(([, options]) => options.name === "idx_price_alerts_user_exchange_symbol");
  assert.deepEqual(instrumentIndex?.[0], { userId: 1, exchange: 1, symbol: 1, createdAt: -1, _id: -1 });
});

test("a genuine ACTIVE-to-TRIGGERED compare-and-set persists its notification in the same transaction", async () => {
  const mock = mockModel();
  const events: NotificationEvent[] = [];
  let notificationIndexesPrepared = false;
  const session = { inTransaction: () => true };
  const persistence = createMongoosePriceAlertPersistence(mock.model, async () => [], {
    withTransaction: async (work) => work(session as never),
    prepareNotifications: async () => { notificationIndexesPrepared = true; },
    createNotificationInTransaction: async (event, usedSession) => {
      assert.equal(usedSession, session);
      events.push(event);
      return undefined;
    },
  });
  await persistence.prepare();
  const triggered = await persistence.triggerForUserIfActive(
    OWNER, ID, "NSE:RELIANCE", "ABOVE", 250_000, NOW, 250_001, NOW, NOW,
  );
  assert.equal(notificationIndexesPrepared, true);
  assert.equal(triggered?.status, "TRIGGERED");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.eventType, "PRICE_ALERT_TRIGGERED");
  assert.match(events[0]?.message ?? "", /₹2500\.01/);
  assert.equal(events[0]?.createdAt.toISOString(), NOW.toISOString());
  assert.equal(mock.calls[0]?.options?.session, session);
});

test("a failed alert compare-and-set creates no notice, and notification failure rejects the transition", async () => {
  const noTransition = mockModel({
    findOneAndUpdate() { return query(null); },
  });
  const noEvents: NotificationEvent[] = [];
  const noTransitionPersistence = createMongoosePriceAlertPersistence(noTransition.model, async () => [], {
    withTransaction: async (work) => work({ inTransaction: () => true } as never),
    prepareNotifications: async () => undefined,
    createNotificationInTransaction: async (event) => { noEvents.push(event); },
  });
  assert.equal(await noTransitionPersistence.triggerForUserIfActive(
    OWNER, ID, "NSE:RELIANCE", "ABOVE", 250_000, NOW, 250_001, NOW, NOW,
  ), null);
  assert.equal(noEvents.length, 0);

  const notificationFailure = createMongoosePriceAlertPersistence(mockModel().model, async () => [], {
    withTransaction: async (work) => work({ inTransaction: () => true } as never),
    prepareNotifications: async () => undefined,
    createNotificationInTransaction: async () => { throw new Error("notification persistence failed"); },
  });
  await assert.rejects(() => notificationFailure.triggerForUserIfActive(
    OWNER, ID, "NSE:RELIANCE", "ABOVE", 250_000, NOW, 250_001, NOW, NOW,
  ), /notification persistence failed/);
});

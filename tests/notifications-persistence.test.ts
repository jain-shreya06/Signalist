import assert from "node:assert/strict";
import test from "node:test";
import { Types, type Model } from "mongoose";
import {
  Notification,
  NotificationSchema,
  type NotificationDocument,
} from "../server/src/models/notification.model.ts";
import { createMongooseNotificationPersistence } from "../server/src/services/notification-persistence.service.ts";
import { createOrderNotificationEvent } from "../server/src/domain/notifications.ts";
import type { NotificationListQuery } from "../server/src/domain/notifications.ts";

const USER_A = "user-a";
const USER_B = "user-b";
const ID = "64b000000000000000000001";
const ORDER_ID = "64b000000000000000000002";
const NOW = new Date("2026-03-01T10:00:00.000Z");
const SESSION = { inTransaction: () => true };

function makeDocument(overrides: Record<string, unknown> = {}) {
  return {
    _id: new Types.ObjectId(ID),
    userId: USER_A,
    category: "ORDER_LIFECYCLE",
    eventType: "ORDER_PLACED",
    title: "Order placed",
    message: "BUY LIMIT order for 2 RELIANCE (NSE) was placed.",
    isRead: false,
    readAt: null,
    sourceEventId: `order:${ORDER_ID}:order_placed`,
    relatedResourceType: "ORDER",
    relatedResourceId: ORDER_ID,
    createdAt: NOW,
    ...overrides,
  };
}

function query<T>(value: T, calls: Array<{ method: string; args?: unknown[] }> = []) {
  const chain = {
    session(session: unknown) { calls.push({ method: "session", args: [session] }); return chain; },
    sort(sort: unknown) { calls.push({ method: "sort", args: [sort] }); return chain; },
    skip(skip: number) { calls.push({ method: "skip", args: [skip] }); return chain; },
    limit(limit: number) { calls.push({ method: "limit", args: [limit] }); return chain; },
    lean() { calls.push({ method: "lean" }); return chain; },
    exec: async () => value,
  };
  return chain;
}

function createModel(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; filter?: Record<string, unknown>; update?: Record<string, unknown>; options?: Record<string, unknown>; args?: unknown[] }> = [];
  const model = {
    findOne(filter: Record<string, unknown>) {
      calls.push({ method: "findOne", filter });
      return query(null, calls);
    },
    async create(documents: Record<string, unknown>[], options: Record<string, unknown>) {
      calls.push({ method: "create", args: [documents, options] });
      return documents.map((document) => makeDocument(document));
    },
    find(filter: Record<string, unknown>) {
      calls.push({ method: "find", filter });
      return query([makeDocument()], calls);
    },
    countDocuments(filter: Record<string, unknown>) {
      calls.push({ method: "countDocuments", filter });
      return query(1, calls);
    },
    findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, options: Record<string, unknown>) {
      calls.push({ method: "findOneAndUpdate", filter, update, options });
      return query(makeDocument({ isRead: true, readAt: NOW }), calls);
    },
    updateMany(filter: Record<string, unknown>, update: Record<string, unknown>, options: Record<string, unknown>) {
      calls.push({ method: "updateMany", filter, update, options });
      return query({ modifiedCount: 2 }, calls);
    },
    ...overrides,
  };
  return { model: model as unknown as Model<NotificationDocument>, calls };
}

function event(userId = USER_A) {
  return createOrderNotificationEvent({
    userId,
    orderId: ORDER_ID,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "LIMIT",
    quantity: 2,
    eventType: "ORDER_PLACED",
    occurredAt: NOW,
  });
}

test("notification event persistence is transaction-bound, defaults unread, and scopes its source lookup", async () => {
  const mock = createModel();
  const persistence = createMongooseNotificationPersistence(mock.model, async () => []);
  await persistence.createEventInTransaction(event(), SESSION as never);
  const lookup = mock.calls.find((call) => call.method === "findOne");
  assert.deepEqual(lookup?.filter, { userId: USER_A, sourceEventId: `order:${ORDER_ID}:order_placed` });
  assert.ok(mock.calls.some((call) => call.method === "session" && call.args?.[0] === SESSION));
  const createdCall = mock.calls.find((call) => call.method === "create");
  assert.equal((createdCall?.args?.[0] as Record<string, unknown>[])[0]?.isRead, false);
  assert.equal((createdCall?.args?.[0] as Record<string, unknown>[])[0]?.readAt, null);
  assert.equal((createdCall?.args?.[1] as Record<string, unknown>).session, SESSION);
  await assert.rejects(() => persistence.createEventInTransaction(event(), { inTransaction: () => false } as never));
});

test("replaying the same source event returns the existing notification and does not create a duplicate", async () => {
  const existing = makeDocument();
  const mock = createModel({ findOne(filter: Record<string, unknown>) {
    mock.calls.push({ method: "findOne", filter });
    return query(existing, mock.calls);
  } });
  const persistence = createMongooseNotificationPersistence(mock.model, async () => []);
  const result = await persistence.createEventInTransaction(event(), SESSION as never);
  assert.equal(result.sourceEventId, existing.sourceEventId);
  assert.equal(mock.calls.some((call) => call.method === "create"), false);
});

test("the same source identity is isolated by owner and a unique-index race fails closed", async () => {
  const mock = createModel();
  const persistence = createMongooseNotificationPersistence(mock.model, async () => []);
  const otherOwner = await persistence.createEventInTransaction(event(USER_B), SESSION as never);
  assert.equal(otherOwner.userId, USER_B);
  assert.equal(mock.calls.some((call) => call.method === "create"), true);

  const duplicateKey = Object.assign(new Error("duplicate key"), { code: 11000 });
  const racingModel = createModel({
    async create() { throw duplicateKey; },
  });
  const racingPersistence = createMongooseNotificationPersistence(racingModel.model, async () => []);
  await assert.rejects(() => racingPersistence.createEventInTransaction(event(), SESSION as never), /duplicate key/);
});

test("notification list is owner-scoped, filtered, paginated, newest-first, and stable by ID", async () => {
  const mock = createModel();
  const persistence = createMongooseNotificationPersistence(mock.model, async () => []);
  const queryInput: NotificationListQuery = { page: 2, pageSize: 10, offset: 10, readState: "unread" };
  const result = await persistence.listForUser(USER_A, queryInput);
  assert.equal(result.totalItems, 1);
  assert.equal(result.items[0]?.userId, USER_A);
  assert.deepEqual(mock.calls[0]?.filter, { userId: USER_A, isRead: false });
  assert.deepEqual(mock.calls.find((call) => call.method === "countDocuments")?.filter, mock.calls[0]?.filter);
  assert.deepEqual(mock.calls.find((call) => call.method === "sort")?.args?.[0], { createdAt: -1, _id: -1 });
  assert.equal(mock.calls.find((call) => call.method === "skip")?.args?.[0], 10);
  assert.equal(mock.calls.find((call) => call.method === "limit")?.args?.[0], 10);
  await persistence.findForUser(USER_B, ID);
  assert.equal(mock.calls.at(-2)?.method, "findOne");
  assert.deepEqual(mock.calls.at(-2)?.filter, { _id: new Types.ObjectId(ID), userId: USER_B });
});

test("unread count and mark operations use persisted owner/read state and are safe to repeat", async () => {
  const mock = createModel();
  const persistence = createMongooseNotificationPersistence(mock.model, async () => []);
  assert.equal(await persistence.unreadCountForUser(USER_A), 1);
  assert.deepEqual(mock.calls[0]?.filter, { userId: USER_A, isRead: false });
  const marked = await persistence.markReadForUser(USER_A, ID, NOW);
  assert.equal(marked?.isRead, true);
  assert.deepEqual(mock.calls.find((call) => call.method === "findOneAndUpdate")?.filter, {
    _id: new Types.ObjectId(ID), userId: USER_A, isRead: false,
  });
  await persistence.markAllReadForUser(USER_B, NOW);
  assert.deepEqual(mock.calls.find((call) => call.method === "updateMany")?.filter, { userId: USER_B, isRead: false });
  assert.equal(await persistence.markAllReadForUser(USER_B, NOW), 2);
});

test("notification schema enforces categories, event identity, ownership, and read metadata", async () => {
  await new Notification(makeDocument()).validate();
  await assert.rejects(() => new Notification(makeDocument({ userId: " " })).validate());
  await assert.rejects(() => new Notification(makeDocument({ category: "UNKNOWN" })).validate());
  await assert.rejects(() => new Notification(makeDocument({ sourceEventId: "order:bad:event" })).validate());
  await assert.rejects(() => new Notification(makeDocument({ isRead: true, readAt: null })).validate());
  await assert.rejects(() => new Notification(makeDocument({ category: "PRICE_ALERT" })).validate());
});

test("notification indexes cover owner history, unread history, and unique source-event identity", () => {
  const indexes = NotificationSchema.indexes();
  assert.deepEqual(indexes.map(([, options]) => options.name), [
    "uniq_notifications_user_sourceEventId",
    "idx_notifications_user_createdAt_id",
    "idx_notifications_user_isRead_createdAt_id",
  ]);
  assert.equal(indexes[0]?.[1].unique, true);
  assert.deepEqual(indexes[2]?.[0], { userId: 1, isRead: 1, createdAt: -1, _id: -1 });
});
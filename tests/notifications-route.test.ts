import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { Request, RequestHandler, Response } from "express";
import { createApp } from "../server/src/app.ts";
import type { NotificationEvent, NotificationListQuery, NotificationRecord } from "../server/src/domain/notifications.ts";
import { createNotificationRouteHandlers } from "../server/src/routes/notification.route.ts";
import { createNotificationService } from "../server/src/services/notification.service.ts";
import type { NotificationPersistence } from "../server/src/services/notification-persistence.service.ts";

const USER_A = "user-a";
const USER_B = "user-b";
const ID_A = "64b000000000000000000001";
const ID_B = "64b000000000000000000002";
const ORDER_ID = "64b000000000000000000003";
const NOW = new Date("2026-03-01T10:00:00.000Z");

function item(id: string, userId: string, createdAt = NOW, isRead = false): NotificationRecord {
  return {
    id,
    userId,
    category: "ORDER_LIFECYCLE",
    eventType: "ORDER_PLACED",
    title: "Order placed",
    message: "BUY LIMIT order for 2 RELIANCE (NSE) was placed.",
    isRead,
    createdAt,
    readAt: isRead ? NOW : null,
    sourceEventId: `order:${ORDER_ID}:order_placed`,
    relatedResourceType: "ORDER",
    relatedResourceId: ORDER_ID,
  };
}

function createFixture() {
  const records = new Map<string, NotificationRecord>([
    [ID_A, item(ID_A, USER_A)],
    [ID_B, item(ID_B, USER_B)],
  ]);
  const calls: Array<{ operation: string; userId: string; id?: string }> = [];
  const persistence: NotificationPersistence = {
    prepare: async () => undefined,
    createEventInTransaction: async (_event: NotificationEvent) => { throw new Error("Not used in API fixture."); },
    listForUser: async (userId, query: NotificationListQuery) => {
      calls.push({ operation: "list", userId });
      const filtered = [...records.values()]
        .filter((record) => record.userId === userId && (query.readState === undefined || record.isRead === (query.readState === "read")))
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id));
      return { items: filtered.slice(query.offset, query.offset + query.pageSize), totalItems: filtered.length };
    },
    unreadCountForUser: async (userId) => {
      calls.push({ operation: "count", userId });
      return [...records.values()].filter((record) => record.userId === userId && !record.isRead).length;
    },
    findForUser: async (userId, id) => {
      calls.push({ operation: "find", userId, id });
      const record = records.get(id);
      return record?.userId === userId ? record : null;
    },
    markReadForUser: async (userId, id, readAt) => {
      calls.push({ operation: "read", userId, id });
      const record = records.get(id);
      if (!record || record.userId !== userId) return null;
      if (!record.isRead) records.set(id, { ...record, isRead: true, readAt });
      return records.get(id)!;
    },
    markAllReadForUser: async (userId, readAt) => {
      calls.push({ operation: "read_all", userId });
      let updated = 0;
      for (const [id, record] of records) {
        if (record.userId === userId && !record.isRead) {
          records.set(id, { ...record, isRead: true, readAt });
          updated += 1;
        }
      }
      return updated;
    },
  };
  const service = createNotificationService(persistence, () => new Date(NOW));
  return { records, calls, service };
}

type FakeResponse = {
  headers: Record<string, string>;
  statusCode: number;
  body: unknown;
  headersSent: boolean;
  setHeader(name: string, value: string): FakeResponse;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

async function invoke(
  handler: RequestHandler,
  input: { params?: Record<string, string>; body?: unknown; query?: Record<string, string> } = {},
): Promise<FakeResponse> {
  const response: FakeResponse = {
    headers: {},
    statusCode: 200,
    body: undefined,
    headersSent: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.headersSent = true; return this; },
  };
  const request = {
    headers: {},
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body,
  } as unknown as Request;
  await handler(request, response as unknown as Response, () => undefined);
  return response;
}

test("notification endpoints require a Better Auth session and return safe no-store errors", async () => {
  const fixture = createFixture();
  const handlers = createNotificationRouteHandlers({ getSession: async () => null, notificationService: fixture.service });
  for (const handler of Object.values(handlers)) {
    const response = await invoke(handler, { params: { notificationId: ID_A } });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.body, { error: "unauthorized" });
    assert.equal(response.headers["cache-control"], "no-store");
  }
});

test("notification listing and unread count derive owner only from the verified session", async () => {
  const fixture = createFixture();
  const handlers = createNotificationRouteHandlers({
    getSession: async () => ({ user: { id: USER_A } }),
    notificationService: fixture.service,
  });
  const listed = await invoke(handlers.list, { query: { page: "1", pageSize: "10", readState: "unread", userId: USER_B } });
  assert.equal(listed.statusCode, 400);
  assert.deepEqual(listed.body, { error: "invalid_query" });
  const page = await invoke(handlers.list, { query: { page: "1", pageSize: "10", readState: "unread" } });
  assert.equal(page.statusCode, 200);
  assert.equal((page.body as { notifications: unknown[] }).notifications.length, 1);
  assert.equal(fixture.calls.at(-1)?.userId, USER_A);
  const count = await invoke(handlers.unreadCount);
  assert.deepEqual(count.body, { unreadCount: 1 });
  assert.equal(fixture.calls.at(-1)?.userId, USER_A);
});

test("read operations are owner-scoped, idempotent, and reject forged bodies and foreign IDs", async () => {
  const fixture = createFixture();
  const handlers = createNotificationRouteHandlers({
    getSession: async () => ({ user: { id: USER_A } }),
    notificationService: fixture.service,
  });
  const forged = await invoke(handlers.markRead, { params: { notificationId: ID_A }, body: { userId: USER_B } });
  assert.equal(forged.statusCode, 400);
  const foreign = await invoke(handlers.markRead, { params: { notificationId: ID_B } });
  assert.equal(foreign.statusCode, 404);
  assert.deepEqual(foreign.body, { error: "notification_not_found" });
  const first = await invoke(handlers.markRead, { params: { notificationId: ID_A } });
  const second = await invoke(handlers.markRead, { params: { notificationId: ID_A } });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal((second.body as { notification: { readAt: string | null } }).notification.readAt, NOW.toISOString());
  assert.equal(fixture.records.get(ID_A)?.isRead, true);
  assert.equal(fixture.records.get(ID_B)?.isRead, false);

  const allFirst = await invoke(handlers.markAllRead, { body: { ownerId: USER_B } });
  assert.equal(allFirst.statusCode, 400);
  const all = await invoke(handlers.markAllRead);
  assert.equal(all.statusCode, 200);
  assert.deepEqual(all.body, { updatedCount: 0, unreadCount: 0, readAt: NOW.toISOString() });
  const repeat = await invoke(handlers.markAllRead);
  assert.equal((repeat.body as { updatedCount: number }).updatedCount, 0);
  assert.equal(fixture.records.get(ID_B)?.isRead, false);
});

test("invalid IDs and pagination fail safely and a mounted Express API serves notification endpoints", async () => {
  const fixture = createFixture();
  const handlers = createNotificationRouteHandlers({
    getSession: async () => ({ user: { id: USER_A } }),
    notificationService: fixture.service,
  });
  assert.equal((await invoke(handlers.markRead, { params: { notificationId: "bad" } })).statusCode, 400);
  assert.equal((await invoke(handlers.list, { query: { pageSize: "1000" } })).statusCode, 400);

  const app = createApp({
    getOrderSession: async () => ({ user: { id: USER_A } }),
    notificationService: fixture.service,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const root = `http://127.0.0.1:${address.port}/api/notifications`;
    const response = await fetch(`${root}/unread-count`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { unreadCount: 1 });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
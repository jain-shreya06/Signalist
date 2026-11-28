import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import test from "node:test";
import {
  createNotificationsApi,
  NotificationApiError,
  parseNotification,
} from "../client/src/notifications/notifications-api.ts";
import {
  NotificationNavigationLink,
  NotificationsPage,
} from "../client/src/notifications/notifications-page.tsx";

const ID = "64b000000000000000000001";
const ORDER_ID = "64b000000000000000000002";
const CREATED_AT = "2026-03-01T10:00:00.000Z";
const NOTIFICATION = {
  id: ID,
  category: "ORDER_LIFECYCLE",
  eventType: "ORDER_PLACED",
  title: "Order placed",
  message: "BUY LIMIT order for 2 RELIANCE (NSE) was placed.",
  isRead: false,
  createdAt: CREATED_AT,
  readAt: null,
  sourceEventId: `order:${ORDER_ID}:order_placed`,
  relatedResourceType: "ORDER",
  relatedResourceId: ORDER_ID,
};

test("notification client validates event, category, read metadata, and hides owner identity", () => {
  assert.equal(parseNotification(NOTIFICATION)?.sourceEventId, NOTIFICATION.sourceEventId);
  assert.equal(parseNotification({ ...NOTIFICATION, isRead: true }), null);
  assert.equal(parseNotification({ ...NOTIFICATION, category: "PRICE_ALERT" }), null);
  assert.equal(parseNotification({ ...NOTIFICATION, userId: "user-a" }), null);
  assert.equal(parseNotification({
    ...NOTIFICATION,
    category: "PRICE_ALERT",
    eventType: "PRICE_ALERT_TRIGGERED",
    relatedResourceType: "PRICE_ALERT",
    relatedResourceId: ID,
    sourceEventId: `price-alert:${ID}:triggered`,
  })?.eventType, "PRICE_ALERT_TRIGGERED");
});

test("notification API retrieves paginated filtered history and uses authenticated no-store requests", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const api = createNotificationsApi(async (input, init) => {
    requests.push({ url: String(input), init });
    if (String(input).includes("unread-count")) return new Response(JSON.stringify({ unreadCount: 2 }), { status: 200 });
    return new Response(JSON.stringify({
      notifications: [NOTIFICATION],
      pagination: { page: 2, pageSize: 20, totalItems: 21, totalPages: 2 },
    }), { status: 200 });
  });
  const page = await api.list(2, "unread");
  assert.equal(page.totalPages, 2);
  assert.equal(new URL(requests[0]!.url, "https://signalist.test").searchParams.get("readState"), "unread");
  assert.equal(requests[0]?.init?.credentials, "include");
  assert.equal(requests[0]?.init?.cache, "no-store");
  assert.equal(await api.unreadCount(), 2);
});

test("mark-one and mark-all APIs validate persisted read results and surface safe errors", async () => {
  const calls: Array<{ url: string; method: string | undefined }> = [];
  const api = createNotificationsApi(async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    if (String(input).endsWith("/read-all")) {
      return new Response(JSON.stringify({ updatedCount: 2, unreadCount: 0, readAt: CREATED_AT }), { status: 200 });
    }
    return new Response(JSON.stringify({ notification: { ...NOTIFICATION, isRead: true, readAt: CREATED_AT } }), { status: 200 });
  });
  const read = await api.markRead(ID);
  assert.equal(read.isRead, true);
  const all = await api.markAllRead();
  assert.equal(all.updatedCount, 2);
  assert.equal(calls[0]?.method, "PATCH");
  assert.equal(calls[1]?.method, "POST");

  const failing = createNotificationsApi(async () => new Response(JSON.stringify({ error: "notification_not_found" }), { status: 404 }));
  await assert.rejects(() => failing.markRead(ID), (error: unknown) =>
    error instanceof NotificationApiError && error.code === "notification_not_found");
});

test("notification page exposes saved-state boundary, retry and read controls without claiming live delivery", () => {
  const page = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(NotificationsPage)));
  assert.match(page, /Notifications/);
  assert.match(page, /Live delivery is not enabled yet/);
  assert.match(page, /Mark all as read/);
  assert.match(page, /Loading notifications/);
  assert.doesNotMatch(page, /delivered live|socket connected|real-time delivery/i);
  const navigation = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(NotificationNavigationLink)));
  assert.match(navigation, /Notifications/);
});
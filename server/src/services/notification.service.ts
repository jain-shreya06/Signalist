import {
  isValidNotificationId,
  isValidNotificationOwnerId,
  parseNotificationListQuery,
  type NotificationListQuery,
  type NotificationRecord,
} from "../domain/notifications.js";
import type { NotificationPersistence } from "./notification-persistence.service.js";
import { notificationPersistence } from "./notification-persistence.service.js";

export type NotificationServiceResult =
  | Readonly<{ kind: "listed"; items: readonly NotificationRecord[]; page: number; pageSize: number; totalItems: number; totalPages: number }>
  | Readonly<{ kind: "counted"; unreadCount: number }>
  | Readonly<{ kind: "read"; notification: NotificationRecord }>
  | Readonly<{ kind: "read_all"; updatedCount: number; unreadCount: number; readAt: Date }>
  | Readonly<{ kind: "invalid_user" | "invalid_id" | "not_found" | "unavailable" }>
  | Readonly<{ kind: "invalid_query"; error: string }>;

export type NotificationService = Readonly<{
  list: (userId: unknown, query: unknown) => Promise<NotificationServiceResult>;
  unreadCount: (userId: unknown) => Promise<NotificationServiceResult>;
  markRead: (userId: unknown, notificationId: unknown) => Promise<NotificationServiceResult>;
  markAllRead: (userId: unknown) => Promise<NotificationServiceResult>;
}>;

export function createNotificationService(
  persistence: NotificationPersistence,
  clock: () => Date = () => new Date(),
): NotificationService {
  let preparation: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    preparation ??= persistence.prepare().catch((error: unknown) => {
      preparation = null;
      throw error;
    });
    await preparation;
  }

  function validNow(): Date {
    const now = clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Notification clock is invalid.");
    return now;
  }

  return Object.freeze({
    async list(userId, rawQuery) {
      if (!isValidNotificationOwnerId(userId)) return { kind: "invalid_user" };
      const parsed = parseNotificationListQuery(rawQuery);
      if (!parsed.success) return { kind: "invalid_query", error: parsed.error };
      try {
        await prepare();
        const page = await persistence.listForUser(userId, parsed.query as NotificationListQuery);
        return {
          kind: "listed",
          items: page.items,
          page: parsed.query.page,
          pageSize: parsed.query.pageSize,
          totalItems: page.totalItems,
          totalPages: Math.ceil(page.totalItems / parsed.query.pageSize),
        };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async unreadCount(userId) {
      if (!isValidNotificationOwnerId(userId)) return { kind: "invalid_user" };
      try {
        await prepare();
        return { kind: "counted", unreadCount: await persistence.unreadCountForUser(userId) };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async markRead(userId, rawNotificationId) {
      if (!isValidNotificationOwnerId(userId)) return { kind: "invalid_user" };
      if (!isValidNotificationId(rawNotificationId)) return { kind: "invalid_id" };
      try {
        await prepare();
        const notification = await persistence.markReadForUser(userId, rawNotificationId, validNow());
        return notification ? { kind: "read", notification } : { kind: "not_found" };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async markAllRead(userId) {
      if (!isValidNotificationOwnerId(userId)) return { kind: "invalid_user" };
      try {
        await prepare();
        const readAt = validNow();
        const updatedCount = await persistence.markAllReadForUser(userId, readAt);
        const unreadCount = await persistence.unreadCountForUser(userId);
        return { kind: "read_all", updatedCount, unreadCount, readAt };
      } catch {
        return { kind: "unavailable" };
      }
    },
  });
}

export const notificationService = createNotificationService(notificationPersistence);
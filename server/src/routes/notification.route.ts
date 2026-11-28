import type { Request, RequestHandler, Response } from "express";
import type { NotificationRecord } from "../domain/notifications.js";
import type { NotificationService, NotificationServiceResult } from "../services/notification.service.js";

type VerifiedSession = Readonly<{ user: Readonly<{ id: string }> }> | null;

type NotificationRouteDependencies = Readonly<{
  getSession: (request: Request) => Promise<VerifiedSession>;
  notificationService: NotificationService;
}>;

export type NotificationRouteHandlers = Readonly<{
  list: RequestHandler;
  unreadCount: RequestHandler;
  markRead: RequestHandler;
  markAllRead: RequestHandler;
}>;

function serializeNotification(notification: NotificationRecord) {
  return {
    id: notification.id,
    category: notification.category,
    eventType: notification.eventType,
    title: notification.title,
    message: notification.message,
    isRead: notification.isRead,
    createdAt: notification.createdAt.toISOString(),
    readAt: notification.readAt?.toISOString() ?? null,
    sourceEventId: notification.sourceEventId,
    relatedResourceType: notification.relatedResourceType,
    relatedResourceId: notification.relatedResourceId,
  };
}

function sendResult(response: Response, result: NotificationServiceResult): void {
  switch (result.kind) {
    case "listed":
      response.status(200).json({
        notifications: result.items.map(serializeNotification),
        pagination: {
          page: result.page,
          pageSize: result.pageSize,
          totalItems: result.totalItems,
          totalPages: result.totalPages,
        },
      });
      return;
    case "counted":
      response.status(200).json({ unreadCount: result.unreadCount });
      return;
    case "read":
      response.status(200).json({ notification: serializeNotification(result.notification) });
      return;
    case "read_all":
      response.status(200).json({
        updatedCount: result.updatedCount,
        unreadCount: result.unreadCount,
        readAt: result.readAt.toISOString(),
      });
      return;
    case "invalid_user":
      response.status(401).json({ error: "unauthorized" });
      return;
    case "invalid_id":
      response.status(400).json({ error: "invalid_notification_id" });
      return;
    case "invalid_query":
      response.status(400).json({ error: result.error });
      return;
    case "not_found":
      response.status(404).json({ error: "notification_not_found" });
      return;
    case "unavailable":
      response.status(503).json({ error: "notifications_unavailable" });
  }
}

function isValidOwnerId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 255;
}

function hasEmptyBody(body: unknown): boolean {
  return body === undefined || body === null || (
    typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0
  );
}

export function createNotificationRouteHandlers(
  dependencies: NotificationRouteDependencies,
): NotificationRouteHandlers {
  function authenticated(
    action: (request: Request, response: Response, userId: string) => Promise<void>,
  ): RequestHandler {
    return async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      try {
        const session = await dependencies.getSession(request);
        if (!session || !isValidOwnerId(session.user?.id)) {
          response.status(401).json({ error: "unauthorized" });
          return;
        }
        await action(request, response, session.user.id);
      } catch {
        if (!response.headersSent) response.status(503).json({ error: "notifications_unavailable" });
      }
    };
  }

  return Object.freeze({
    list: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.notificationService.list(userId, request.query));
    }),
    unreadCount: authenticated(async (_request, response, userId) => {
      sendResult(response, await dependencies.notificationService.unreadCount(userId));
    }),
    markRead: authenticated(async (request, response, userId) => {
      if (!hasEmptyBody(request.body)) {
        response.status(400).json({ error: "invalid_request_body" });
        return;
      }
      const notificationId = typeof request.params.notificationId === "string" ? request.params.notificationId : "";
      sendResult(response, await dependencies.notificationService.markRead(userId, notificationId));
    }),
    markAllRead: authenticated(async (request, response, userId) => {
      if (!hasEmptyBody(request.body)) {
        response.status(400).json({ error: "invalid_request_body" });
        return;
      }
      sendResult(response, await dependencies.notificationService.markAllRead(userId));
    }),
  });
}
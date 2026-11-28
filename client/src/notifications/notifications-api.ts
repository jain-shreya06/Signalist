export const NOTIFICATION_PAGE_SIZE = 20;

export type NotificationCategory = "ORDER_LIFECYCLE" | "PRICE_ALERT";
export type NotificationEventType =
  | "ORDER_PLACED"
  | "ORDER_FILLED"
  | "ORDER_REJECTED"
  | "ORDER_CANCELLED"
  | "ORDER_EXPIRED"
  | "PRICE_ALERT_TRIGGERED";
export type NotificationReadFilter = "all" | "read" | "unread";

export type NotificationItem = Readonly<{
  id: string;
  category: NotificationCategory;
  eventType: NotificationEventType;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: string;
  readAt: string | null;
  sourceEventId: string;
  relatedResourceType: "ORDER" | "PRICE_ALERT";
  relatedResourceId: string;
}>;

export type NotificationPage = Readonly<{
  notifications: readonly NotificationItem[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}>;

export class NotificationApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "NotificationApiError";
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => Object.hasOwn(value, key));
}

const OBJECT_ID = /^[a-f\d]{24}$/i;
const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CATEGORIES = new Set<NotificationCategory>(["ORDER_LIFECYCLE", "PRICE_ALERT"]);
const EVENT_TYPES = new Set<NotificationEventType>([
  "ORDER_PLACED", "ORDER_FILLED", "ORDER_REJECTED", "ORDER_CANCELLED", "ORDER_EXPIRED", "PRICE_ALERT_TRIGGERED",
]);

function isDateString(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function parseNotification(value: unknown): NotificationItem | null {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "id", "category", "eventType", "title", "message", "isRead", "createdAt", "readAt", "sourceEventId",
    "relatedResourceType", "relatedResourceId",
  ])) return null;
  const alertEvent = value.eventType === "PRICE_ALERT_TRIGGERED";
  const sourceEventId = typeof value.sourceEventId === "string" ? value.sourceEventId : "";
  const resourceId = typeof value.relatedResourceId === "string" ? value.relatedResourceId : "";
  const sourceEventMatches = alertEvent
    ? sourceEventId === `price-alert:${resourceId}:triggered`
    : value.eventType === "ORDER_FILLED"
      ? /^trade:[a-f\d]{24}:order_filled$/i.test(sourceEventId)
      : sourceEventId === `order:${resourceId}:${String(value.eventType).toLowerCase()}`;
  if (
    typeof value.id !== "string" || !OBJECT_ID.test(value.id) ||
    typeof value.category !== "string" || !CATEGORIES.has(value.category as NotificationCategory) ||
    typeof value.eventType !== "string" || !EVENT_TYPES.has(value.eventType as NotificationEventType) ||
    (value.category === "PRICE_ALERT") !== alertEvent ||
    typeof value.title !== "string" || value.title.trim().length === 0 || value.title.length > 100 ||
    typeof value.message !== "string" || value.message.trim().length === 0 || value.message.length > 500 ||
    typeof value.isRead !== "boolean" || !isDateString(value.createdAt) ||
    !(value.readAt === null || isDateString(value.readAt)) || (value.isRead !== (value.readAt !== null)) ||
    typeof value.sourceEventId !== "string" || !/^(?:order|trade|price-alert):[a-f\d]{24}:[a-z_]+$/i.test(value.sourceEventId) ||
    !sourceEventMatches ||
    (value.relatedResourceType !== "ORDER" && value.relatedResourceType !== "PRICE_ALERT") ||
    (value.relatedResourceType === "PRICE_ALERT") !== alertEvent ||
    typeof value.relatedResourceId !== "string" || !OBJECT_ID.test(value.relatedResourceId)
  ) return null;
  return {
    id: value.id,
    category: value.category as NotificationCategory,
    eventType: value.eventType as NotificationEventType,
    title: value.title,
    message: value.message,
    isRead: value.isRead,
    createdAt: value.createdAt,
    readAt: value.readAt as string | null,
    sourceEventId: value.sourceEventId,
    relatedResourceType: value.relatedResourceType,
    relatedResourceId: value.relatedResourceId,
  };
}

async function responseJson(response: Response): Promise<unknown> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new NotificationApiError("invalid_response", response.status);
  }
  if (!response.ok) {
    const code = isRecord(value) && typeof value.error === "string" ? value.error : "request_failed";
    throw new NotificationApiError(code, response.status);
  }
  return value;
}

export function createNotificationsApi(request: FetchLike = fetch) {
  async function send(path: string, init?: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await request(path, {
        ...init,
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "application/json", ...init?.headers },
      });
    } catch {
      throw new NotificationApiError("network_error", 0);
    }
    return responseJson(response);
  }

  return Object.freeze({
    async list(page = 1, readState: NotificationReadFilter = "all"): Promise<NotificationPage> {
      const params = new URLSearchParams({ page: String(page), pageSize: String(NOTIFICATION_PAGE_SIZE) });
      if (readState !== "all") params.set("readState", readState);
      const value = await send(`/api/notifications?${params}`);
      if (!isRecord(value) || !Array.isArray(value.notifications) || !isRecord(value.pagination)) {
        throw new NotificationApiError("invalid_response", 200);
      }
      const notifications = value.notifications.map(parseNotification);
      const pagination = value.pagination;
      if (
        notifications.some((item) => item === null) ||
        !Number.isSafeInteger(pagination.page) || pagination.page !== page ||
        pagination.pageSize !== NOTIFICATION_PAGE_SIZE ||
        !Number.isSafeInteger(pagination.totalItems) || (pagination.totalItems as number) < 0 ||
        !Number.isSafeInteger(pagination.totalPages) || (pagination.totalPages as number) < 0
      ) throw new NotificationApiError("invalid_response", 200);
      return {
        notifications: notifications as NotificationItem[],
        page: pagination.page as number,
        pageSize: pagination.pageSize as number,
        totalItems: pagination.totalItems as number,
        totalPages: pagination.totalPages as number,
      };
    },
    async unreadCount(): Promise<number> {
      const value = await send("/api/notifications/unread-count");
      if (!isRecord(value) || !Number.isSafeInteger(value.unreadCount) || (value.unreadCount as number) < 0) {
        throw new NotificationApiError("invalid_response", 200);
      }
      return value.unreadCount as number;
    },
    async markRead(notificationId: string): Promise<NotificationItem> {
      const value = await send(`/api/notifications/${encodeURIComponent(notificationId)}/read`, { method: "PATCH" });
      if (!isRecord(value)) throw new NotificationApiError("invalid_response", 200);
      const notification = parseNotification(value.notification);
      if (!notification || !notification.isRead) throw new NotificationApiError("invalid_response", 200);
      return notification;
    },
    async markAllRead(): Promise<Readonly<{ updatedCount: number; unreadCount: number; readAt: string }>> {
      const value = await send("/api/notifications/read-all", { method: "POST" });
      if (!isRecord(value) || !Number.isSafeInteger(value.updatedCount) || (value.updatedCount as number) < 0 ||
          !Number.isSafeInteger(value.unreadCount) || (value.unreadCount as number) < 0 || !isDateString(value.readAt)) {
        throw new NotificationApiError("invalid_response", 200);
      }
      return {
        updatedCount: value.updatedCount as number,
        unreadCount: value.unreadCount as number,
        readAt: value.readAt,
      };
    },
  });
}

export const notificationsApi = createNotificationsApi();
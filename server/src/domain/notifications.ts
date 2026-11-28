export const NOTIFICATION_CATEGORIES = ["ORDER_LIFECYCLE", "PRICE_ALERT"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const NOTIFICATION_EVENT_TYPES = [
  "ORDER_PLACED",
  "ORDER_FILLED",
  "ORDER_REJECTED",
  "ORDER_CANCELLED",
  "ORDER_EXPIRED",
  "PRICE_ALERT_TRIGGERED",
] as const;
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export const NOTIFICATION_LIMITS = Object.freeze({
  maxUserIdLength: 255,
  maxTitleLength: 100,
  maxMessageLength: 500,
  defaultPageSize: 20,
  maxPageSize: 100,
  maxOffset: 1_000_000,
});

export type NotificationResourceType = "ORDER" | "PRICE_ALERT";

export type NotificationRecord = Readonly<{
  id: string;
  userId: string;
  category: NotificationCategory;
  eventType: NotificationEventType;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: Date;
  readAt: Date | null;
  sourceEventId: string;
  relatedResourceType: NotificationResourceType;
  relatedResourceId: string;
}>;

export type NotificationEvent = Readonly<Omit<NotificationRecord, "id" | "isRead" | "readAt">>;

export type NotificationListQuery = Readonly<{
  page: number;
  pageSize: number;
  offset: number;
  readState?: "read" | "unread";
}>;

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseNotificationListQuery(value: unknown):
  | { success: true; query: NotificationListQuery }
  | { success: false; error: string } {
  if (!isRecord(value) || Object.keys(value).some((key) => !["page", "pageSize", "readState"].includes(key))) {
    return { success: false, error: "invalid_query" };
  }

  function parsePositiveInteger(raw: unknown, fallback: number): number | null {
    if (raw === undefined) return fallback;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    const number = Number(raw);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  }

  const page = parsePositiveInteger(value.page, 1);
  const pageSize = parsePositiveInteger(value.pageSize, NOTIFICATION_LIMITS.defaultPageSize);
  if (page === null || pageSize === null || pageSize > NOTIFICATION_LIMITS.maxPageSize) {
    return { success: false, error: "invalid_pagination" };
  }
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset) || offset > NOTIFICATION_LIMITS.maxOffset) {
    return { success: false, error: "invalid_pagination" };
  }
  let readState: "read" | "unread" | undefined;
  if (value.readState !== undefined) {
    if (value.readState !== "read" && value.readState !== "unread") {
      return { success: false, error: "invalid_read_state" };
    }
    readState = value.readState;
  }
  return {
    success: true,
    query: { page, pageSize, offset, ...(readState === undefined ? {} : { readState }) },
  };
}

export function isValidNotificationId(value: unknown): value is string {
  return typeof value === "string" && OBJECT_ID_PATTERN.test(value);
}

export function isValidNotificationOwnerId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= NOTIFICATION_LIMITS.maxUserIdLength;
}

export function formatPaise(paiseValue: number): string {
  if (!Number.isSafeInteger(paiseValue) || paiseValue < 0) throw new TypeError("A safe paise amount is required.");
  const amount = BigInt(paiseValue);
  const rupees = amount / 100n;
  const paise = (amount % 100n).toString().padStart(2, "0");
  return `₹${rupees}.${paise}`;
}

export function createOrderNotificationEvent(input: Readonly<{
  userId: string;
  orderId: string;
  exchange: "NSE" | "BSE";
  symbol: string;
  side: "BUY" | "SELL";
  orderType: "MARKET" | "LIMIT" | "STOP_LOSS" | "BRACKET";
  quantity: number;
  eventType: Extract<NotificationEventType, "ORDER_PLACED" | "ORDER_FILLED" | "ORDER_REJECTED" | "ORDER_CANCELLED" | "ORDER_EXPIRED">;
  occurredAt: Date;
  sourceId?: string;
}>): NotificationEvent {
  if (!isValidNotificationOwnerId(input.userId) || !isValidNotificationId(input.orderId) ||
      (input.sourceId !== undefined && !isValidNotificationId(input.sourceId)) ||
      !Number.isSafeInteger(input.quantity) || input.quantity <= 0 ||
      !(input.occurredAt instanceof Date) || !Number.isFinite(input.occurredAt.getTime())) {
    throw new TypeError("Invalid order lifecycle notification source.");
  }
  const messages: Record<typeof input.eventType, Readonly<{ title: string; verb: string }>> = {
    ORDER_PLACED: { title: "Order placed", verb: "was placed" },
    ORDER_FILLED: { title: "Order filled", verb: "was filled" },
    ORDER_REJECTED: { title: "Order rejected", verb: "was rejected" },
    ORDER_CANCELLED: { title: "Order cancelled", verb: "was cancelled" },
    ORDER_EXPIRED: { title: "Order expired", verb: "expired" },
  };
  const details = messages[input.eventType];
  const sourceType = input.eventType === "ORDER_FILLED" ? "trade" : "order";
  const sourceId = input.sourceId ?? input.orderId;
  return {
    userId: input.userId,
    category: "ORDER_LIFECYCLE",
    eventType: input.eventType,
    title: details.title,
    message: `${input.side} ${input.orderType} order for ${input.quantity} ${input.symbol} (${input.exchange}) ${details.verb}.`,
    createdAt: new Date(input.occurredAt),
    sourceEventId: `${sourceType}:${sourceId}:${input.eventType.toLowerCase()}`,
    relatedResourceType: "ORDER",
    relatedResourceId: input.orderId,
  };
}

export function createPriceAlertNotificationEvent(input: Readonly<{
  userId: string;
  alertId: string;
  exchange: "NSE" | "BSE";
  symbol: string;
  condition: "ABOVE" | "BELOW";
  thresholdPaise: number;
  triggeredPricePaise: number;
  triggeredAt: Date;
}>): NotificationEvent {
  if (!isValidNotificationOwnerId(input.userId) || !isValidNotificationId(input.alertId) ||
      !Number.isSafeInteger(input.thresholdPaise) || input.thresholdPaise <= 0 ||
      !Number.isSafeInteger(input.triggeredPricePaise) || input.triggeredPricePaise <= 0 ||
      !(input.triggeredAt instanceof Date) || !Number.isFinite(input.triggeredAt.getTime())) {
    throw new TypeError("Invalid price-alert notification source.");
  }
  return {
    userId: input.userId,
    category: "PRICE_ALERT",
    eventType: "PRICE_ALERT_TRIGGERED",
    title: "Price alert triggered",
    message: `${input.condition} alert for ${input.symbol} (${input.exchange}) triggered at ${formatPaise(input.triggeredPricePaise)}.`,
    createdAt: new Date(input.triggeredAt),
    sourceEventId: `price-alert:${input.alertId}:triggered`,
    relatedResourceType: "PRICE_ALERT",
    relatedResourceId: input.alertId,
  };
}
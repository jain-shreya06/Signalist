import { Schema, model, models, type Document, type Model } from "mongoose";
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENT_TYPES,
  NOTIFICATION_LIMITS,
  isValidNotificationId,
  isValidNotificationOwnerId,
} from "../domain/notifications.js";

export interface NotificationDocument extends Document {
  userId: string;
  category: "ORDER_LIFECYCLE" | "PRICE_ALERT";
  eventType: "ORDER_PLACED" | "ORDER_FILLED" | "ORDER_REJECTED" | "ORDER_CANCELLED" | "ORDER_EXPIRED" | "PRICE_ALERT_TRIGGERED";
  title: string;
  message: string;
  isRead: boolean;
  createdAt: Date;
  readAt: Date | null;
  sourceEventId: string;
  relatedResourceType: "ORDER" | "PRICE_ALERT";
  relatedResourceId: string;
}

const sourceEventPattern = /^(?:order|trade|price-alert):[a-f\d]{24}:[a-z_]+$/i;

export const NotificationSchema = new Schema<NotificationDocument>(
  {
    userId: {
      type: String,
      required: true,
      immutable: true,
      maxlength: NOTIFICATION_LIMITS.maxUserIdLength,
      validate: { validator: isValidNotificationOwnerId },
    },
    category: { type: String, required: true, enum: NOTIFICATION_CATEGORIES, immutable: true },
    eventType: { type: String, required: true, enum: NOTIFICATION_EVENT_TYPES, immutable: true },
    title: { type: String, required: true, immutable: true, maxlength: NOTIFICATION_LIMITS.maxTitleLength, trim: true },
    message: { type: String, required: true, immutable: true, maxlength: NOTIFICATION_LIMITS.maxMessageLength, trim: true },
    isRead: { type: Boolean, required: true, default: false },
    readAt: { type: Date, default: null },
    sourceEventId: {
      type: String,
      required: true,
      immutable: true,
      maxlength: 120,
      match: sourceEventPattern,
    },
    relatedResourceType: { type: String, required: true, enum: ["ORDER", "PRICE_ALERT"], immutable: true },
    relatedResourceId: {
      type: String,
      required: true,
      immutable: true,
      validate: { validator: isValidNotificationId },
    },
  },
  { collection: "notifications", timestamps: { createdAt: true, updatedAt: false }, versionKey: false, strict: "throw" },
);

NotificationSchema.pre("validate", function () {
  const isPriceAlertEvent = this.eventType === "PRICE_ALERT_TRIGGERED";
  const expectedSourceEventId = isPriceAlertEvent
    ? `price-alert:${this.relatedResourceId}:triggered`
    : this.eventType === "ORDER_FILLED"
      ? null
      : `order:${this.relatedResourceId}:${this.eventType.toLowerCase()}`;
  const sourceEventMatches = expectedSourceEventId === null
    ? /^trade:[a-f\d]{24}:order_filled$/i.test(this.sourceEventId)
    : this.sourceEventId === expectedSourceEventId;
  if (
    (this.category === "PRICE_ALERT") !== isPriceAlertEvent ||
    (this.relatedResourceType === "PRICE_ALERT") !== isPriceAlertEvent ||
    !sourceEventMatches ||
    ((this.relatedResourceType === "ORDER" || this.relatedResourceType === "PRICE_ALERT") &&
      !isValidNotificationId(this.relatedResourceId)) ||
    (this.isRead === true) !== (this.readAt instanceof Date && Number.isFinite(this.readAt.getTime()))
  ) {
    this.invalidate("category", "Notification category, resource, and read state must be consistent.");
  }
});

NotificationSchema.index(
  { userId: 1, sourceEventId: 1 },
  { unique: true, name: "uniq_notifications_user_sourceEventId" },
);
NotificationSchema.index(
  { userId: 1, createdAt: -1, _id: -1 },
  { name: "idx_notifications_user_createdAt_id" },
);
NotificationSchema.index(
  { userId: 1, isRead: 1, createdAt: -1, _id: -1 },
  { name: "idx_notifications_user_isRead_createdAt_id" },
);

export const Notification: Model<NotificationDocument> =
  (models.Notification as Model<NotificationDocument> | undefined) ??
  model<NotificationDocument>("Notification", NotificationSchema);

/** Create declared notification indexes without dropping or reconciling existing indexes. */
export async function ensureNotificationIndexes(): Promise<void> {
  await Notification.createIndexes();
}
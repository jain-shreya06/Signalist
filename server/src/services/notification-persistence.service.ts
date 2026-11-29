import { Types, type ClientSession, type FilterQuery, type Model } from "mongoose";
import {
  type NotificationEvent,
  type NotificationListQuery,
  type NotificationRecord,
} from "../domain/notifications.js";
import {
  Notification as NotificationModel,
  ensureNotificationIndexes,
  type NotificationDocument,
} from "../models/notification.model.js";
import { registerAfterMongoCommit } from "./mongo-transaction.service.js";
import { realtimeEventPublisher } from "./realtime-event-publisher.js";

export type NotificationPage = Readonly<{ items: readonly NotificationRecord[]; totalItems: number }>;

export type NotificationPersistence = Readonly<{
  prepare: () => Promise<void>;
  createEventInTransaction: (event: NotificationEvent, session: ClientSession) => Promise<NotificationRecord>;
  listForUser: (userId: string, query: NotificationListQuery) => Promise<NotificationPage>;
  unreadCountForUser: (userId: string) => Promise<number>;
  findForUser: (userId: string, notificationId: string) => Promise<NotificationRecord | null>;
  markReadForUser: (userId: string, notificationId: string, readAt: Date) => Promise<NotificationRecord | null>;
  markAllReadForUser: (userId: string, readAt: Date) => Promise<number>;
}>;

type NotificationDocumentLike = NotificationDocument | Readonly<Record<string, unknown>>;

function asPlainObject(value: NotificationDocumentLike): Readonly<Record<string, unknown>> {
  if ("toObject" in value && typeof value.toObject === "function") {
    return value.toObject({ depopulate: true, versionKey: false }) as Readonly<Record<string, unknown>>;
  }
  return value as unknown as Readonly<Record<string, unknown>>;
}

function toNotification(value: NotificationDocumentLike): NotificationRecord {
  const record = asPlainObject(value);
  return {
    id: String(record._id),
    userId: String(record.userId),
    category: record.category as NotificationRecord["category"],
    eventType: record.eventType as NotificationRecord["eventType"],
    title: String(record.title),
    message: String(record.message),
    isRead: record.isRead === true,
    createdAt: new Date(record.createdAt as Date),
    readAt: record.readAt instanceof Date ? new Date(record.readAt) : null,
    sourceEventId: String(record.sourceEventId),
    relatedResourceType: record.relatedResourceType as NotificationRecord["relatedResourceType"],
    relatedResourceId: String(record.relatedResourceId),
  };
}

function buildFilter(userId: string, query: NotificationListQuery): FilterQuery<NotificationDocument> {
  return {
    userId,
    ...(query.readState === undefined ? {} : { isRead: query.readState === "read" }),
  };
}

function sameEvent(existing: NotificationRecord, event: NotificationEvent): boolean {
  return existing.userId === event.userId &&
    existing.category === event.category &&
    existing.eventType === event.eventType &&
    existing.title === event.title &&
    existing.message === event.message &&
    existing.sourceEventId === event.sourceEventId &&
    existing.relatedResourceType === event.relatedResourceType &&
    existing.relatedResourceId === event.relatedResourceId &&
    existing.createdAt.getTime() === event.createdAt.getTime();
}

export function createMongooseNotificationPersistence(
  model: Model<NotificationDocument> = NotificationModel,
  createIndexes: () => Promise<unknown> = () => ensureNotificationIndexes(),
): NotificationPersistence {
  let indexesReady: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    indexesReady ??= createIndexes().then(() => undefined).catch((error: unknown) => {
      indexesReady = null;
      throw error;
    });
    await indexesReady;
  }

  return Object.freeze({
    prepare,
    async createEventInTransaction(event, session) {
      if (!session.inTransaction()) throw new Error("Notification source events require an active MongoDB transaction.");
      const existing = await model.findOne({ userId: event.userId, sourceEventId: event.sourceEventId })
        .session(session)
        .lean()
        .exec();
      if (existing) {
        const record = toNotification(existing as unknown as NotificationDocumentLike);
        if (!sameEvent(record, event)) throw new Error("Notification source event identity conflicts with persisted data.");
        return record;
      }
      const [created] = await model.create([{
        ...event,
        isRead: false,
        readAt: null,
      }], { session });
      if (!created) throw new Error("Notification event was not persisted.");
      const notification = toNotification(created);
      registerAfterMongoCommit(session, `${notification.userId}:${notification.sourceEventId}`, () => {
        realtimeEventPublisher.publishNotification(notification);
      });
      return notification;
    },
    async listForUser(userId, query) {
      const filter = buildFilter(userId, query);
      const [items, totalItems] = await Promise.all([
        model.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(query.offset)
          .limit(query.pageSize)
          .lean()
          .exec(),
        model.countDocuments(filter).exec(),
      ]);
      if (!Number.isSafeInteger(totalItems) || totalItems < 0) throw new Error("Notification count is invalid.");
      return { items: items.map((item) => toNotification(item as unknown as NotificationDocumentLike)), totalItems };
    },
    async unreadCountForUser(userId) {
      const count = await model.countDocuments({ userId, isRead: false }).exec();
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("Unread notification count is invalid.");
      return count;
    },
    async findForUser(userId, notificationId) {
      const notification = await model.findOne({ _id: new Types.ObjectId(notificationId), userId }).lean().exec();
      return notification ? toNotification(notification as unknown as NotificationDocumentLike) : null;
    },
    async markReadForUser(userId, notificationId, readAt) {
      const updated = await model.findOneAndUpdate(
        { _id: new Types.ObjectId(notificationId), userId, isRead: false },
        { $set: { isRead: true, readAt } },
        { new: true, runValidators: true, timestamps: false },
      ).lean().exec();
      if (updated) return toNotification(updated as unknown as NotificationDocumentLike);
      return this.findForUser(userId, notificationId);
    },
    async markAllReadForUser(userId, readAt) {
      const result = await model.updateMany(
        { userId, isRead: false },
        { $set: { isRead: true, readAt } },
        { runValidators: true, timestamps: false },
      ).exec();
      if (!Number.isSafeInteger(result.modifiedCount) || result.modifiedCount < 0) {
        throw new Error("Notification update count is invalid.");
      }
      return result.modifiedCount;
    },
  });
}

export const notificationPersistence = createMongooseNotificationPersistence();
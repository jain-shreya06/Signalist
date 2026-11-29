import { Types, type ClientSession, type FilterQuery, type Model } from "mongoose";
import {
  type PriceAlert,
  type PriceAlertConfiguration,
  type PriceAlertListQuery,
  type PriceAlertStatus,
} from "../domain/price-alert.js";
import { createPriceAlertNotificationEvent, type NotificationEvent } from "../domain/notifications.js";
import {
  PriceAlert as PriceAlertModel,
  ensurePriceAlertIndexes,
  type PriceAlertDocument,
} from "../models/price-alert.model.js";
import { withMongoTransaction } from "./mongo-transaction.service.js";
import { notificationPersistence } from "./notification-persistence.service.js";

export type NewPriceAlert = Readonly<{
  userId: string;
  configuration: PriceAlertConfiguration;
  idempotencyKey: string;
  requestFingerprint: string;
  now: Date;
}>;

export type PriceAlertPage = Readonly<{ items: readonly PriceAlert[]; totalItems: number }>;

type PriceAlertNotificationIntegration = Readonly<{
  withTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
  prepareNotifications: () => Promise<void>;
  createNotificationInTransaction: (event: NotificationEvent, session: ClientSession) => Promise<unknown>;
}>;

export type PriceAlertPersistence = Readonly<{
  prepare: () => Promise<void>;
  createForUser: (input: NewPriceAlert) => Promise<Readonly<{ kind: "created" | "replayed" | "idempotency_conflict"; alert?: PriceAlert }>>;
  listForUser: (userId: string, query: PriceAlertListQuery) => Promise<PriceAlertPage>;
  findForUser: (userId: string, alertId: string) => Promise<PriceAlert | null>;
  findById: (alertId: string) => Promise<PriceAlert | null>;
  findActiveForInstrument: (
    exchange: "NSE" | "BSE",
    symbol: string,
    limit: number,
    session?: ClientSession,
    afterId?: string | null,
  ) => Promise<readonly PriceAlert[]>;
  updateForUser: (userId: string, alertId: string, configuration: PriceAlertConfiguration, now: Date) => Promise<PriceAlert | null>;
  transitionForUser: (
    userId: string,
    alertId: string,
    from: readonly PriceAlertStatus[],
    to: PriceAlertStatus,
    now: Date,
  ) => Promise<PriceAlert | null>;
  triggerForUserIfActive: (
    userId: string,
    alertId: string,
    instrumentKey: string,
    expectedCondition: "ABOVE" | "BELOW",
    expectedThresholdPaise: number,
    expectedUpdatedAt: Date,
    observedPricePaise: number,
    observedAt: Date,
    updatedAt: Date,
  ) => Promise<PriceAlert | null>;
}>;

type PriceAlertDocumentLike = PriceAlertDocument | Readonly<Record<string, unknown>>;

function asPlainObject(value: PriceAlertDocumentLike): Readonly<Record<string, unknown>> {
  if ("toObject" in value && typeof value.toObject === "function") {
    return value.toObject({ depopulate: true, versionKey: false }) as Readonly<Record<string, unknown>>;
  }
  return value as unknown as Readonly<Record<string, unknown>>;
}

function toPriceAlert(value: PriceAlertDocumentLike): PriceAlert {
  const record = asPlainObject(value);
  const exchange = record.exchange as "NSE" | "BSE";
  const symbol = String(record.symbol);
  return {
    id: String(record._id),
    userId: String(record.userId),
    instrument: { exchange, symbol },
    instrumentKey: String(record.instrumentKey),
    condition: record.condition as "ABOVE" | "BELOW",
    thresholdPaise: Number(record.thresholdPaise),
    label: typeof record.label === "string" ? record.label : null,
    status: record.status as PriceAlertStatus,
    createdAt: new Date(record.createdAt as Date),
    updatedAt: new Date(record.updatedAt as Date),
    triggeredAt: record.triggeredAt instanceof Date ? new Date(record.triggeredAt) : null,
    triggeredPricePaise: typeof record.triggeredPricePaise === "number" ? record.triggeredPricePaise : null,
  };
}

function objectId(id: string): Types.ObjectId {
  return new Types.ObjectId(id);
}

function buildFilter(userId: string, query: PriceAlertListQuery): FilterQuery<PriceAlertDocument> {
  const filter: FilterQuery<PriceAlertDocument> = { userId };
  if (query.filters.status) filter.status = query.filters.status;
  if (query.filters.exchange) filter.exchange = query.filters.exchange;
  if (query.filters.symbol) filter.symbol = query.filters.symbol;
  return filter;
}

export function createMongoosePriceAlertPersistence(
  model: Model<PriceAlertDocument> = PriceAlertModel,
  createIndexes: () => Promise<unknown> = () => ensurePriceAlertIndexes(),
  notificationIntegration?: PriceAlertNotificationIntegration,
): PriceAlertPersistence {
  let indexesReady: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    indexesReady ??= Promise.all([
      createIndexes(),
      notificationIntegration?.prepareNotifications(),
    ]).then(() => undefined).catch((error: unknown) => {
      indexesReady = null;
      throw error;
    });
    await indexesReady;
  }

  async function findByIdempotency(input: NewPriceAlert): Promise<PriceAlert | null> {
    const existing = await model.findOne({ userId: input.userId, idempotencyKey: input.idempotencyKey }).lean().exec();
    if (!existing) return null;
    return toPriceAlert(existing as unknown as PriceAlertDocumentLike);
  }

  return Object.freeze({
    prepare,
    async createForUser(input) {
      try {
        const document = await model.create({
          userId: input.userId,
          exchange: input.configuration.instrument.exchange,
          symbol: input.configuration.instrument.symbol,
          instrumentKey: input.configuration.instrumentKey,
          condition: input.configuration.condition,
          thresholdPaise: input.configuration.thresholdPaise,
          label: input.configuration.label,
          status: "ACTIVE",
          triggeredAt: null,
          triggeredPricePaise: null,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: input.requestFingerprint,
          createdAt: input.now,
          updatedAt: input.now,
        });
        return { kind: "created", alert: toPriceAlert(document) };
      } catch (writeError) {
        let existing: PriceAlert | null;
        try {
          existing = await findByIdempotency(input);
        } catch {
          throw writeError;
        }
        if (!existing) throw writeError;
        const existingDocument = await model.findOne({
          userId: input.userId,
          idempotencyKey: input.idempotencyKey,
        }).select({ requestFingerprint: 1 }).lean().exec();
        const fingerprint = existingDocument?.requestFingerprint;
        if (fingerprint !== input.requestFingerprint) return { kind: "idempotency_conflict" };
        return { kind: "replayed", alert: existing };
      }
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
      if (!Number.isSafeInteger(totalItems) || totalItems < 0) throw new Error("Price alert count is invalid.");
      return { items: items.map((item) => toPriceAlert(item as unknown as PriceAlertDocumentLike)), totalItems };
    },
    async findForUser(userId, alertId) {
      const alert = await model.findOne({ _id: objectId(alertId), userId }).lean().exec();
      return alert ? toPriceAlert(alert as unknown as PriceAlertDocumentLike) : null;
    },
    async findById(alertId) {
      if (!/^[a-f\d]{24}$/i.test(alertId)) return null;
      const alert = await model.findById(objectId(alertId)).lean().exec();
      return alert ? toPriceAlert(alert as unknown as PriceAlertDocumentLike) : null;
    },
    async findActiveForInstrument(exchange, symbol, limit, session, afterId) {
      if (!Number.isSafeInteger(limit) || limit < 1) return [];
      const filter = {
        exchange,
        symbol,
        status: "ACTIVE",
        ...(afterId ? { _id: { $gt: objectId(afterId) } } : {}),
      };
      let query = model.find(filter)
        .sort({ _id: 1 })
        .limit(limit);
      if (session) query = query.session(session);
      const alerts = await query.lean().exec();
      return alerts.map((alert) => toPriceAlert(alert as unknown as PriceAlertDocumentLike));
    },
    async updateForUser(userId, alertId, configuration, now) {
      const alert = await model.findOneAndUpdate(
        { _id: objectId(alertId), userId, status: { $in: ["ACTIVE", "DISABLED"] } },
        {
          $set: {
            exchange: configuration.instrument.exchange,
            symbol: configuration.instrument.symbol,
            instrumentKey: configuration.instrumentKey,
            condition: configuration.condition,
            thresholdPaise: configuration.thresholdPaise,
            label: configuration.label,
            updatedAt: now,
          },
        },
        { new: true, runValidators: true, timestamps: false },
      ).lean().exec();
      return alert ? toPriceAlert(alert as unknown as PriceAlertDocumentLike) : null;
    },
    async transitionForUser(userId, alertId, from, to, now) {
      const alert = await model.findOneAndUpdate(
        { _id: objectId(alertId), userId, status: { $in: [...from] } },
        { $set: { status: to, updatedAt: now } },
        { new: true, runValidators: true, timestamps: false },
      ).lean().exec();
      return alert ? toPriceAlert(alert as unknown as PriceAlertDocumentLike) : null;
    },
    async triggerForUserIfActive(userId, alertId, instrumentKey, expectedCondition, expectedThresholdPaise, expectedUpdatedAt, observedPricePaise, observedAt, updatedAt) {
      const filter = {
        _id: objectId(alertId),
        userId,
        instrumentKey,
        condition: expectedCondition,
        thresholdPaise: expectedThresholdPaise,
        updatedAt: expectedUpdatedAt,
        status: "ACTIVE",
      };
      const update = {
        $set: {
          status: "TRIGGERED",
          triggeredAt: observedAt,
          triggeredPricePaise: observedPricePaise,
          updatedAt,
        },
      };
      if (!notificationIntegration) {
        const alert = await model.findOneAndUpdate(
          filter,
          update,
          { new: true, runValidators: true, timestamps: false },
        ).lean().exec();
        return alert ? toPriceAlert(alert as unknown as PriceAlertDocumentLike) : null;
      }
      return notificationIntegration.withTransaction(async (session) => {
        const alert = await model.findOneAndUpdate(
          filter,
          update,
          { new: true, runValidators: true, timestamps: false, session },
        ).lean().exec();
        if (!alert) return null;
        const persistedAlert = toPriceAlert(alert as unknown as PriceAlertDocumentLike);
        if (persistedAlert.status !== "TRIGGERED" || !persistedAlert.triggeredAt || !persistedAlert.triggeredPricePaise) {
          throw new Error("Persisted price-alert trigger metadata is incomplete.");
        }
        await notificationIntegration.createNotificationInTransaction(createPriceAlertNotificationEvent({
          userId: persistedAlert.userId,
          alertId: persistedAlert.id,
          exchange: persistedAlert.instrument.exchange,
          symbol: persistedAlert.instrument.symbol,
          condition: persistedAlert.condition,
          thresholdPaise: persistedAlert.thresholdPaise,
          triggeredPricePaise: persistedAlert.triggeredPricePaise,
          triggeredAt: persistedAlert.triggeredAt,
        }), session);
        return persistedAlert;
      });
    },
  });
}

export const priceAlertPersistence = createMongoosePriceAlertPersistence(
  PriceAlertModel,
  () => ensurePriceAlertIndexes(),
  {
    withTransaction: withMongoTransaction,
    prepareNotifications: notificationPersistence.prepare,
    createNotificationInTransaction: notificationPersistence.createEventInTransaction,
  },
);

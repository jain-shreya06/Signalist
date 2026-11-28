import { Schema, model, models, Types, type ClientSession, type Document, type Model } from "mongoose";
import { isValidIdempotencyKey } from "../domain/order-idempotency.js";

export const IDEMPOTENCY_STATES = ["in_progress", "completed", "rejected", "uncertain"] as const;
export type IdempotencyState = (typeof IDEMPOTENCY_STATES)[number];

export interface OrderIdempotencyDocument extends Document {
  userId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  status: IdempotencyState;
  attemptToken?: string;
  leaseExpiresAt?: Date | null;
  resultReference?: string;
  rejectionCode?: string;
  finalizedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderIdempotencyRecord = Readonly<{
  recordId: string;
  userId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  status: IdempotencyState;
  attemptToken: string | null;
  leaseExpiresAt: Date | null;
  resultReference?: string;
  rejectionCode?: string;
  finalizedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}>;

const fingerprintPattern = /^[a-f0-9]{64}$/;
const safeReferencePattern = /^[A-Za-z0-9._~-]{1,128}$/;
const safeRejectionCodePattern = /^[a-z][a-z0-9_]{0,63}$/;

export const OrderIdempotencySchema = new Schema<OrderIdempotencyDocument>(
  {
    userId: { type: String, required: true, immutable: true, maxlength: 255 },
    idempotencyKey: {
      type: String,
      required: true,
      immutable: true,
      validate: {
        validator: isValidIdempotencyKey,
        message: "idempotencyKey has an invalid format.",
      },
    },
    requestFingerprint: {
      type: String,
      required: true,
      immutable: true,
      match: fingerprintPattern,
    },
    status: { type: String, required: true, enum: IDEMPOTENCY_STATES },
    attemptToken: { type: String, required: false, match: /^[a-f0-9]{32}$/ },
    leaseExpiresAt: { type: Date, default: null },
    resultReference: {
      type: String,
      validate: {
        validator: (value: string | undefined) => value === undefined || safeReferencePattern.test(value),
        message: "resultReference has an invalid format.",
      },
    },
    rejectionCode: {
      type: String,
      validate: {
        validator: (value: string | undefined) => value === undefined || safeRejectionCodePattern.test(value),
        message: "rejectionCode has an invalid format.",
      },
    },
    finalizedAt: { type: Date, default: null },
  },
  {
    collection: "order_idempotency",
    timestamps: true,
    versionKey: false,
  },
);

OrderIdempotencySchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, name: "uniq_order_idempotency_user_key" },
);

export const OrderIdempotencyRecordModel: Model<OrderIdempotencyDocument> =
  (models.OrderIdempotencyRecord as Model<OrderIdempotencyDocument> | undefined) ??
  model<OrderIdempotencyDocument>("OrderIdempotencyRecord", OrderIdempotencySchema);

/** Explicitly create the unique constraint before any idempotency claim can be made. */
export async function ensureOrderIdempotencyIndexes(): Promise<void> {
  await OrderIdempotencyRecordModel.createIndexes();
}

function toRecord(document: OrderIdempotencyDocument): OrderIdempotencyRecord {
  return {
    recordId: document._id.toString(),
    userId: document.userId,
    idempotencyKey: document.idempotencyKey,
    requestFingerprint: document.requestFingerprint,
    status: document.status,
    attemptToken: typeof document.attemptToken === "string" ? document.attemptToken : null,
    leaseExpiresAt: document.leaseExpiresAt instanceof Date ? document.leaseExpiresAt : null,
    ...(document.resultReference === undefined ? {} : { resultReference: document.resultReference }),
    ...(document.rejectionCode === undefined ? {} : { rejectionCode: document.rejectionCode }),
    finalizedAt: document.finalizedAt instanceof Date ? document.finalizedAt : null,
    createdAt: document.createdAt instanceof Date ? document.createdAt : null,
    updatedAt: document.updatedAt instanceof Date ? document.updatedAt : null,
  };
}

export type NewOrderIdempotencyRecord = Pick<
  OrderIdempotencyRecord,
  "userId" | "idempotencyKey" | "requestFingerprint" | "attemptToken" | "leaseExpiresAt"
>;

export type IdempotencyFinalState = Readonly<{
  status: "completed";
  resultReference: string;
}> | Readonly<{
  status: "rejected";
  rejectionCode: string;
}>;

export const orderIdempotencyRepository = {
  async create(record: NewOrderIdempotencyRecord): Promise<OrderIdempotencyRecord> {
    const document = await new OrderIdempotencyRecordModel({
      ...record,
      status: "in_progress",
    }).save({ w: "majority" });
    return toRecord(document);
  },

  async findByIdentity(
    userId: string,
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<OrderIdempotencyRecord | null> {
    let query = OrderIdempotencyRecordModel.findOne({ userId, idempotencyKey });
    if (session) query = query.session(session);
    const document = await query.exec();
    return document ? toRecord(document) : null;
  },

  async findByRecordId(recordId: string, session?: ClientSession): Promise<OrderIdempotencyRecord | null> {
    let query = OrderIdempotencyRecordModel.findById(recordId);
    if (session) query = query.session(session);
    const document = await query.exec();
    return document ? toRecord(document) : null;
  },

  async finalize(
    record: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    finalState: IdempotencyFinalState,
    session?: ClientSession,
    finalizedAt: Date = new Date(),
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(record.recordId) || !record.attemptToken ||
      !(finalizedAt instanceof Date) || !Number.isSafeInteger(finalizedAt.getTime())) return false;
    const filter = {
      _id: new Types.ObjectId(record.recordId),
      userId: record.userId,
      requestFingerprint: record.requestFingerprint,
      attemptToken: record.attemptToken,
      status: "in_progress",
    };
    const updateFields = { ...finalState, finalizedAt, leaseExpiresAt: null, updatedAt: finalizedAt };
    const update = session
      ? await OrderIdempotencyRecordModel.updateOne(filter, { $set: updateFields }, { session, runValidators: true }).exec()
      : await OrderIdempotencyRecordModel.collection.updateOne(filter, { $set: updateFields }, { writeConcern: { w: "majority" } });
    return update.modifiedCount === 1;
  },
  async reclaim(
    record: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "idempotencyKey" | "requestFingerprint" | "attemptToken">,
    attemptToken: string,
    leaseExpiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(record.recordId) || !record.attemptToken ||
      !Number.isSafeInteger(leaseExpiresAt.getTime()) || !Number.isSafeInteger(now.getTime())) return false;
    const update = await OrderIdempotencyRecordModel.collection.updateOne(
      {
        _id: new Types.ObjectId(record.recordId),
        userId: record.userId,
        idempotencyKey: record.idempotencyKey,
        requestFingerprint: record.requestFingerprint,
        status: "in_progress",
        attemptToken: record.attemptToken,
        leaseExpiresAt: { $lte: now },
      },
      { $set: { attemptToken, leaseExpiresAt, updatedAt: now } },
      { writeConcern: { w: "majority" } },
    );
    return update.modifiedCount === 1;
  },
  async renew(
    claim: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    leaseExpiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(claim.recordId) || !claim.attemptToken ||
      !Number.isSafeInteger(leaseExpiresAt.getTime()) || !Number.isSafeInteger(now.getTime())) return false;
    const update = await OrderIdempotencyRecordModel.collection.updateOne(
      {
        _id: new Types.ObjectId(claim.recordId),
        userId: claim.userId,
        requestFingerprint: claim.requestFingerprint,
        attemptToken: claim.attemptToken,
        status: "in_progress",
        leaseExpiresAt: { $gt: now },
      },
      { $set: { leaseExpiresAt, updatedAt: now } },
      { writeConcern: { w: "majority" } },
    );
    return update.modifiedCount === 1;
  },
  async makeRetryable(
    claim: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    now: Date,
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(claim.recordId) || !claim.attemptToken || !Number.isSafeInteger(now.getTime())) return false;
    const update = await OrderIdempotencyRecordModel.collection.updateOne(
      {
        _id: new Types.ObjectId(claim.recordId),
        userId: claim.userId,
        requestFingerprint: claim.requestFingerprint,
        attemptToken: claim.attemptToken,
        status: "in_progress",
      },
      { $set: { leaseExpiresAt: now, updatedAt: now } },
      { writeConcern: { w: "majority" } },
    );
    return update.modifiedCount === 1;
  },
  async markUncertain(
    claim: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint" | "attemptToken">,
    now: Date,
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(claim.recordId) || !claim.attemptToken || !Number.isSafeInteger(now.getTime())) return false;
    const update = await OrderIdempotencyRecordModel.collection.updateOne(
      {
        _id: new Types.ObjectId(claim.recordId),
        userId: claim.userId,
        requestFingerprint: claim.requestFingerprint,
        attemptToken: claim.attemptToken,
        status: "in_progress",
      },
      { $set: { status: "uncertain", leaseExpiresAt: null, updatedAt: now } },
      { writeConcern: { w: "majority" } },
    );
    return update.modifiedCount === 1;
  },
};
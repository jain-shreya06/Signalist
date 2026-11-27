import { Schema, model, models, type ClientSession, type Document, type Model } from "mongoose";
import { isValidIdempotencyKey } from "../domain/order-idempotency.js";

export const IDEMPOTENCY_STATES = ["in_progress", "completed", "rejected"] as const;
export type IdempotencyState = (typeof IDEMPOTENCY_STATES)[number];

export interface OrderIdempotencyDocument extends Document {
  userId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  status: IdempotencyState;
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
    ...(document.resultReference === undefined ? {} : { resultReference: document.resultReference }),
    ...(document.rejectionCode === undefined ? {} : { rejectionCode: document.rejectionCode }),
    finalizedAt: document.finalizedAt instanceof Date ? document.finalizedAt : null,
    createdAt: document.createdAt instanceof Date ? document.createdAt : null,
    updatedAt: document.updatedAt instanceof Date ? document.updatedAt : null,
  };
}

export type NewOrderIdempotencyRecord = Pick<
  OrderIdempotencyRecord,
  "userId" | "idempotencyKey" | "requestFingerprint"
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
    record: Pick<OrderIdempotencyRecord, "recordId" | "userId" | "requestFingerprint">,
    finalState: IdempotencyFinalState,
    session?: ClientSession,
    finalizedAt: Date = new Date(),
  ): Promise<boolean> {
    if (!(finalizedAt instanceof Date) || !Number.isSafeInteger(finalizedAt.getTime())) return false;
    const options = session
      ? { session, runValidators: true }
      : { runValidators: true, w: "majority" };
    const update = await OrderIdempotencyRecordModel.updateOne(
      {
        _id: record.recordId,
        userId: record.userId,
        requestFingerprint: record.requestFingerprint,
        status: "in_progress",
      },
      { $set: { ...finalState, finalizedAt } },
      options,
    ).exec();
    return update.modifiedCount === 1;
  },
};
import { Schema, model, models, type Document, type Model } from "mongoose";
import { validateMarketDataPriceEvent } from "../domain/market-data/market-data.validation.js";
import type { MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";

export const BACKGROUND_JOB_TYPES = [
  "ORDER_EXPIRY",
  "MARKET_DATA_EVENT",
  "ORDER_EVALUATION",
  "PRICE_ALERT_EVALUATION",
] as const;
export type BackgroundJobType = (typeof BACKGROUND_JOB_TYPES)[number];

export const BACKGROUND_JOB_STATUSES = [
  "PENDING",
  "PROCESSING",
  "RETRY_SCHEDULED",
  "COMPLETED",
  "DEAD_LETTERED",
] as const;
export type BackgroundJobStatus = (typeof BACKGROUND_JOB_STATUSES)[number];

export type BackgroundJobPayload =
  | Readonly<{ orderId: string }>
  | Readonly<{ event: MarketDataPriceEvent }>
  | Readonly<{ orderId: string; event: MarketDataPriceEvent }>
  | Readonly<{ alertId: string; event: MarketDataPriceEvent }>;

export interface BackgroundJobDocument extends Document {
  jobType: BackgroundJobType;
  payload: BackgroundJobPayload;
  relatedOrderId?: string;
  sourceEventId?: string;
  orderFanoutCursor?: string;
  alertFanoutCursor?: string;
  orderFanoutComplete: boolean;
  alertFanoutComplete: boolean;
  deduplicationKey: string;
  status: BackgroundJobStatus;
  scheduledAt: Date;
  processingStartedAt?: Date;
  completedAt?: Date;
  deadLetteredAt?: Date;
  attemptCount: number;
  maxAttempts: number;
  workerId?: string;
  claimToken?: string;
  leaseExpiresAt?: Date;
  lastErrorClass?: string;
  lastErrorSummary?: string;
  lastErrorAt?: Date;
  lastDurationMs?: number;
  createdAt: Date;
  updatedAt: Date;
}

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

export function isValidBackgroundJobPayload(
  jobType: unknown,
  value: unknown,
): value is BackgroundJobPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  if (jobType === "ORDER_EXPIRY") {
    return exactKeys(payload, ["orderId"]) && typeof payload.orderId === "string" && OBJECT_ID_PATTERN.test(payload.orderId);
  }
  if (jobType === "MARKET_DATA_EVENT") {
    return exactKeys(payload, ["event"]) && validateMarketDataPriceEvent(payload.event).success;
  }
  if (jobType === "ORDER_EVALUATION") {
    return exactKeys(payload, ["orderId", "event"]) &&
      typeof payload.orderId === "string" && OBJECT_ID_PATTERN.test(payload.orderId) &&
      validateMarketDataPriceEvent(payload.event).success;
  }
  if (jobType === "PRICE_ALERT_EVALUATION") {
    return exactKeys(payload, ["alertId", "event"]) &&
      typeof payload.alertId === "string" && OBJECT_ID_PATTERN.test(payload.alertId) &&
      validateMarketDataPriceEvent(payload.event).success;
  }
  return false;
}

export const BackgroundJobSchema = new Schema<BackgroundJobDocument>(
  {
    jobType: { type: String, required: true, enum: BACKGROUND_JOB_TYPES, immutable: true },
    payload: {
      type: Schema.Types.Mixed,
      required: true,
      immutable: true,
      validate: {
        validator: function (this: BackgroundJobDocument, value: unknown): boolean {
          return isValidBackgroundJobPayload(this.jobType, value);
        },
        message: "Background job payload does not match its job type.",
      },
    },
    relatedOrderId: {
      type: String,
      immutable: true,
      validate: { validator: (value: string | undefined) => value === undefined || OBJECT_ID_PATTERN.test(value) },
    },
    sourceEventId: { type: String, immutable: true, maxlength: 256 },
    orderFanoutCursor: { type: String, match: /^[a-f\d]{24}$/i },
    alertFanoutCursor: { type: String, match: /^[a-f\d]{24}$/i },
    orderFanoutComplete: { type: Boolean, required: true, default: false },
    alertFanoutComplete: { type: Boolean, required: true, default: false },
    deduplicationKey: { type: String, required: true, immutable: true, match: /^[a-f\d]{64}$/ },
    status: { type: String, required: true, enum: BACKGROUND_JOB_STATUSES, default: "PENDING" },
    scheduledAt: { type: Date, required: true },
    processingStartedAt: { type: Date },
    completedAt: { type: Date },
    deadLetteredAt: { type: Date },
    attemptCount: { type: Number, required: true, default: 0, min: 0, max: 1_000_000 },
    maxAttempts: { type: Number, required: true, min: 1, max: 100 },
    workerId: { type: String, maxlength: 128 },
    claimToken: { type: String, match: /^[a-f\d-]{36}$/i },
    leaseExpiresAt: { type: Date },
    lastErrorClass: { type: String, maxlength: 64, match: /^[a-z][a-z0-9_]{0,63}$/ },
    lastErrorSummary: { type: String, maxlength: 240 },
    lastErrorAt: { type: Date },
    lastDurationMs: { type: Number, min: 0, max: Number.MAX_SAFE_INTEGER },
  },
  { collection: "background_jobs", timestamps: true, versionKey: false, strict: "throw" },
);

BackgroundJobSchema.pre("validate", function () {
  const hasLease = typeof this.workerId === "string" && typeof this.claimToken === "string" &&
    this.leaseExpiresAt instanceof Date && Number.isFinite(this.leaseExpiresAt.getTime());
  if ((this.status === "PROCESSING") !== hasLease) {
    this.invalidate("status", "Only a processing job may have an active worker lease.");
  }
  if (this.status === "COMPLETED" && !(this.completedAt instanceof Date && Number.isFinite(this.completedAt.getTime()))) {
    this.invalidate("completedAt", "Completed jobs require a terminal timestamp.");
  }
  if (this.status === "DEAD_LETTERED" && !(this.deadLetteredAt instanceof Date && Number.isFinite(this.deadLetteredAt.getTime()))) {
    this.invalidate("deadLetteredAt", "Dead-lettered jobs require a terminal timestamp.");
  }
});

BackgroundJobSchema.index(
  { deduplicationKey: 1 },
  { unique: true, name: "uniq_background_jobs_deduplicationKey" },
);
BackgroundJobSchema.index(
  { status: 1, scheduledAt: 1, createdAt: 1, _id: 1 },
  { name: "idx_background_jobs_due" },
);
BackgroundJobSchema.index(
  { status: 1, leaseExpiresAt: 1, createdAt: 1 },
  { name: "idx_background_jobs_expired_lease" },
);
BackgroundJobSchema.index(
  { relatedOrderId: 1, status: 1 },
  { name: "idx_background_jobs_order_status" },
);
BackgroundJobSchema.index(
  { sourceEventId: 1, status: 1 },
  { sparse: true, name: "idx_background_jobs_event_status" },
);
BackgroundJobSchema.index(
  { jobType: 1, status: 1, scheduledAt: 1 },
  { name: "idx_background_jobs_type_status_scheduled" },
);
BackgroundJobSchema.index(
  { status: 1, completedAt: 1 },
  { name: "idx_background_jobs_completed_retention" },
);

export const BackgroundJob: Model<BackgroundJobDocument> =
  (models.BackgroundJob as Model<BackgroundJobDocument> | undefined) ??
  model<BackgroundJobDocument>("BackgroundJob", BackgroundJobSchema);

export async function ensureBackgroundJobIndexes(): Promise<void> {
  await BackgroundJob.createIndexes();
}
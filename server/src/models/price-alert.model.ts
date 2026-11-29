import { Schema, model, models, type Document, type Model } from "mongoose";
import {
  PRICE_ALERT_CONDITIONS,
  PRICE_ALERT_LIMITS,
  PRICE_ALERT_STATUSES,
  canonicalInstrumentKey,
  isValidPriceAlertIdempotencyKey,
} from "../domain/price-alert.js";
import { normalizeSymbol, validateExchange } from "../domain/market-data/market-data.validation.js";

export interface PriceAlertDocument extends Document {
  userId: string;
  exchange: "NSE" | "BSE";
  symbol: string;
  instrumentKey: string;
  condition: "ABOVE" | "BELOW";
  thresholdPaise: number;
  label: string | null;
  status: "ACTIVE" | "TRIGGERED" | "DISABLED" | "CANCELLED";
  triggeredAt: Date | null;
  triggeredPricePaise: number | null;
  idempotencyKey: string;
  requestFingerprint: string;
  createdAt: Date;
  updatedAt: Date;
}

const fingerprintPattern = /^[a-f0-9]{64}$/;

export const PriceAlertSchema = new Schema<PriceAlertDocument>(
  {
    userId: {
      type: String,
      required: true,
      immutable: true,
      maxlength: PRICE_ALERT_LIMITS.maxUserIdLength,
      validate: { validator: (value: string) => typeof value === "string" && value.trim().length > 0 },
    },
    exchange: {
      type: String,
      required: true,
      enum: ["NSE", "BSE"],
      set: (value: unknown) => {
        const result = validateExchange(value);
        return result.success ? result.exchange : value;
      },
    },
    symbol: {
      type: String,
      required: true,
      set: (value: unknown) => {
        const result = normalizeSymbol(value);
        return result.success ? result.symbol : value;
      },
      validate: { validator: (value: string) => normalizeSymbol(value).success },
    },
    instrumentKey: {
      type: String,
      required: true,
      validate: { validator: (value: string) => /^(?:NSE|BSE):[A-Z0-9][A-Z0-9.&-]{0,29}$/.test(value) },
    },
    condition: { type: String, required: true, enum: PRICE_ALERT_CONDITIONS },
    thresholdPaise: {
      type: Number,
      required: true,
      validate: { validator: (value: number) => Number.isSafeInteger(value) && value > 0 },
    },
    label: {
      type: String,
      default: null,
      maxlength: PRICE_ALERT_LIMITS.maxLabelLength,
      validate: { validator: (value: string | null) => value === null || (typeof value === "string" && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value)) },
    },
    status: { type: String, required: true, enum: PRICE_ALERT_STATUSES, default: "ACTIVE" },
    triggeredAt: { type: Date, default: null },
    triggeredPricePaise: {
      type: Number,
      default: null,
      validate: { validator: (value: number | null) => value === null || (Number.isSafeInteger(value) && value > 0) },
    },
    idempotencyKey: {
      type: String,
      required: true,
      immutable: true,
      validate: { validator: isValidPriceAlertIdempotencyKey },
    },
    requestFingerprint: { type: String, required: true, immutable: true, match: fingerprintPattern },
  },
  { collection: "price_alerts", timestamps: true, versionKey: false, strict: "throw" },
);

PriceAlertSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, name: "uniq_price_alerts_user_idempotencyKey" },
);

PriceAlertSchema.pre("validate", function () {
  if (this.instrumentKey !== canonicalInstrumentKey({ exchange: this.exchange, symbol: this.symbol })) {
    this.invalidate("instrumentKey", "instrumentKey must match the canonical exchange and symbol.");
  }
  const hasTriggerTimestamp = this.triggeredAt instanceof Date && Number.isFinite(this.triggeredAt.getTime());
  const hasTriggerPrice = typeof this.triggeredPricePaise === "number" && Number.isSafeInteger(this.triggeredPricePaise) && this.triggeredPricePaise > 0;
  if ((this.status === "TRIGGERED") !== (hasTriggerTimestamp && hasTriggerPrice) || hasTriggerTimestamp !== hasTriggerPrice) {
    this.invalidate("status", "Only a triggered alert may contain both trigger metadata fields.");
  }
});
PriceAlertSchema.index(
  { userId: 1, createdAt: -1, _id: -1 },
  { name: "idx_price_alerts_user_createdAt_id" },
);
PriceAlertSchema.index(
  { userId: 1, status: 1, createdAt: -1, _id: -1 },
  { name: "idx_price_alerts_user_status_createdAt_id" },
);
PriceAlertSchema.index(
  { userId: 1, exchange: 1, symbol: 1, createdAt: -1, _id: -1 },
  { name: "idx_price_alerts_user_exchange_symbol" },
);
PriceAlertSchema.index(
  { exchange: 1, symbol: 1, status: 1, _id: 1 },
  { name: "idx_price_alerts_instrument_status_id" },
);

export const PriceAlert: Model<PriceAlertDocument> =
  (models.PriceAlert as Model<PriceAlertDocument> | undefined) ??
  model<PriceAlertDocument>("PriceAlert", PriceAlertSchema);

/** Create declared alert indexes without dropping or reconciling existing indexes. */
export async function ensurePriceAlertIndexes(): Promise<void> {
  await PriceAlert.createIndexes();
}

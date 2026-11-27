import { Schema, model, models, type Document, type Model } from "mongoose";

export interface PortfolioDocument extends Document {
  userId: string;
  currency: "INR";
  availableCashPaise: number;
  reservedCashPaise: number;
  lastResetAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const safeNonNegativePaise = {
  validator: (value: number) => Number.isSafeInteger(value) && value >= 0,
  message: "Cash amounts must be non-negative safe integers in paise.",
};

export const PortfolioSchema = new Schema<PortfolioDocument>(
  {
    userId: { type: String, required: true, immutable: true },
    currency: { type: String, required: true, default: "INR", immutable: true, enum: ["INR"] },
    availableCashPaise: {
      type: Number,
      required: true,
      default: 100_000_000,
      validate: safeNonNegativePaise,
    },
    reservedCashPaise: {
      type: Number,
      required: true,
      default: 0,
      validate: safeNonNegativePaise,
    },
    lastResetAt: { type: Date, default: null },
  },
  {
    collection: "portfolios",
    timestamps: true,
    versionKey: false,
  },
);

PortfolioSchema.index({ userId: 1 }, { unique: true, name: "uniq_portfolios_userId" });

export const Portfolio: Model<PortfolioDocument> =
  (models.Portfolio as Model<PortfolioDocument> | undefined) ??
  model<PortfolioDocument>("Portfolio", PortfolioSchema);

/** Create declared portfolio indexes without dropping or reconciling existing indexes. */
export async function ensurePortfolioIndexes(): Promise<void> {
  await Portfolio.createIndexes();
}

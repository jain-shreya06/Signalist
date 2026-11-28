import { Schema, model, models, type Document, type Model } from "mongoose";
import {
  EXCHANGES,
  ORDER_SIDES,
  type Trade as TradeFields,
} from "../domain/trading.types.js";
import { calculateGrossExecutionValuePaise } from "../domain/trade-execution.js";
import {
  isNonBlankString,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "../domain/trading-validation.js";

export interface TradeDocument extends TradeFields, Document {}

function isValidGrossValue(
  value: unknown,
  quantity: unknown,
  executionPricePaise: unknown,
): boolean {
  if (!isPositiveSafeInteger(value)) return false;
  const expected = calculateGrossExecutionValuePaise(quantity, executionPricePaise);
  return expected.success && value === expected.grossValuePaise;
}

function isValidExecutionDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

export const TradeSchema = new Schema<TradeDocument>(
  {
    userId: {
      type: String,
      required: true,
      immutable: true,
      validate: {
        validator: isNonBlankString,
        message: "userId must be a non-blank string.",
      },
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      immutable: true,
    },
    fillSequence: {
      type: Number,
      required: true,
      immutable: true,
      validate: {
        validator: isPositiveSafeInteger,
        message: "fillSequence must be a positive safe integer.",
      },
    },
    exchange: {
      type: String,
      required: true,
      enum: EXCHANGES,
      immutable: true,
      set: normalizeTradingIdentifier,
    },
    symbol: {
      type: String,
      required: true,
      immutable: true,
      set: normalizeTradingIdentifier,
      validate: {
        validator: isStockSymbol,
        message: "symbol must be a valid normalized exchange listing symbol.",
      },
    },
    side: { type: String, required: true, enum: ORDER_SIDES, immutable: true },
    quantity: {
      type: Number,
      required: true,
      immutable: true,
      validate: {
        validator: isPositiveSafeInteger,
        message: "quantity must be a positive safe integer number of shares.",
      },
    },
    executionPricePaise: {
      type: Number,
      required: true,
      immutable: true,
      validate: {
        validator: isPositiveSafeInteger,
        message: "executionPricePaise must be a positive safe integer.",
      },
    },
    grossValuePaise: {
      type: Number,
      required: true,
      immutable: true,
      validate: {
        validator: function (this: TradeDocument, value: number): boolean {
          return isValidGrossValue(value, this.quantity, this.executionPricePaise);
        },
        message: "grossValuePaise must safely equal quantity multiplied by executionPricePaise.",
      },
    },
    currency: { type: String, required: true, immutable: true, enum: ["INR"] },
    providerId: {
      type: String,
      required: true,
      immutable: true,
      trim: true,
      maxlength: 128,
      validate: {
        validator: isNonBlankString,
        message: "providerId must be a non-blank provider identifier.",
      },
    },
    providerAt: { type: Date, required: true, immutable: true },
    quoteFetchedAt: { type: Date, required: true, immutable: true },
    dataMode: { type: String, required: true, immutable: true, enum: ["realtime"] },
    executedAt: {
      type: Date,
      required: true,
      immutable: true,
      validate: {
        validator: function (this: TradeDocument, value: Date): boolean {
          return (
            isValidExecutionDate(this.providerAt) &&
            isValidExecutionDate(this.quoteFetchedAt) &&
            isValidExecutionDate(value) &&
            this.providerAt.getTime() <= this.quoteFetchedAt.getTime() &&
            this.quoteFetchedAt.getTime() <= value.getTime()
          );
        },
        message: "execution timestamps must be valid and ordered providerAt <= quoteFetchedAt <= executedAt.",
      },
    },
  },
  {
    collection: "trades",
    timestamps: true,
    versionKey: false,
  },
);

TradeSchema.index(
  { orderId: 1, fillSequence: 1 },
  { unique: true, name: "uniq_trades_order_fillSequence" },
);
TradeSchema.index(
  { userId: 1, executedAt: -1 },
  { name: "idx_trades_user_executedAt" },
);
TradeSchema.index(
  { userId: 1, executedAt: -1, _id: -1 },
  { name: "idx_trades_history_user_executedAt_id" },
);
TradeSchema.index(
  { userId: 1, exchange: 1, symbol: 1, executedAt: -1, _id: -1 },
  { name: "idx_trades_history_user_instrument_executedAt_id" },
);

export const Trade: Model<TradeDocument> =
  (models.Trade as Model<TradeDocument> | undefined) ??
  model<TradeDocument>("Trade", TradeSchema);

/** Create declared trade indexes without dropping or reconciling existing indexes. */
export async function ensureTradeIndexes(): Promise<void> {
  await Trade.createIndexes();
}

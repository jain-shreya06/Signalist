import { Schema, model, models, type Document, type Model } from "mongoose";
import {
  EXCHANGES,
  ORDER_SIDES,
  ORDER_STATUSES,
  ORDER_TYPES,
  type Order as OrderFields,
  type OrderExecutionProvenance,
  type OrderStatus,
  type OrderType,
} from "../domain/trading.types.js";
import { isOrderFillStateConsistent } from "../domain/order-rules.js";
import {
  isNonBlankString,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "../domain/trading-validation.js";

export interface OrderDocument extends OrderFields, Document {
  status: OrderStatus;
  orderType: OrderType;
}

const rejectionCodePattern = /^[a-z][a-z0-9_]{0,63}$/;

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function hasConsistentLifecycleMetadata(order: OrderDocument, status: string): boolean {
  if (status === "FILLED") {
    const execution = order.execution;
    return (
      execution !== undefined &&
      isPositiveSafeInteger(execution.executionPricePaise) &&
      execution.currency === "INR" &&
      isNonBlankString(execution.providerId) &&
      isValidDate(execution.providerAt) &&
      isValidDate(execution.quoteFetchedAt) &&
      isValidDate(execution.executedAt) &&
      execution.providerAt.getTime() <= execution.quoteFetchedAt.getTime() &&
      execution.quoteFetchedAt.getTime() <= execution.executedAt.getTime() &&
      execution.dataMode === "realtime" &&
      isValidDate(order.completedAt) &&
      order.completedAt.getTime() === execution.executedAt.getTime() &&
      order.rejectionCode === undefined &&
      order.rejectedAt === undefined
    );
  }

  if (status === "REJECTED") {
    return (
      typeof order.rejectionCode === "string" &&
      rejectionCodePattern.test(order.rejectionCode) &&
      isValidDate(order.rejectedAt) &&
      order.execution === undefined &&
      order.completedAt === undefined
    );
  }

  return (
    order.rejectionCode === undefined &&
    order.rejectedAt === undefined &&
    order.execution === undefined &&
    order.completedAt === undefined
  );
}

const OrderExecutionSchema = new Schema<OrderExecutionProvenance>(
  {
    executionPricePaise: {
      type: Number,
      required: true,
      validate: {
        validator: isPositiveSafeInteger,
        message: "executionPricePaise must be a positive safe integer in paise.",
      },
    },
    currency: { type: String, required: true, enum: ["INR"] },
    providerId: { type: String, required: true, trim: true, maxlength: 128 },
    providerAt: { type: Date, required: true },
    quoteFetchedAt: { type: Date, required: true },
    dataMode: { type: String, required: true, enum: ["realtime"] },
    executedAt: { type: Date, required: true },
  },
  { _id: false, versionKey: false },
);

export const OrderSchema = new Schema<OrderDocument>(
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
    orderType: { type: String, required: true, enum: ORDER_TYPES, immutable: true },
    quantity: {
      type: Number,
      required: true,
      immutable: true,
      validate: {
        validator: isPositiveSafeInteger,
        message: "quantity must be a positive safe integer number of shares.",
      },
    },
    filledQuantity: {
      type: Number,
      required: true,
      default: 0,
      validate: {
        validator: function (this: OrderDocument, value: number): boolean {
          return (
            isNonNegativeSafeInteger(value) &&
            isPositiveSafeInteger(this.quantity) &&
            value <= this.quantity
          );
        },
        message: "filledQuantity must be a non-negative safe integer no greater than quantity.",
      },
    },
    limitPricePaise: {
      type: Number,
      required: function (this: OrderDocument): boolean {
        return this.orderType === "LIMIT";
      },
      validate: {
        validator: function (this: OrderDocument, value: number | undefined): boolean {
          if (this.orderType === "MARKET") return value === undefined;
          return isPositiveSafeInteger(value);
        },
        message: "LIMIT orders require a positive safe-integer price; MARKET orders must omit it.",
      },
    },
    status: {
      type: String,
      required: true,
      enum: ORDER_STATUSES,
      default: "PENDING",
      validate: {
        validator: function (this: OrderDocument, value: string): boolean {
          if (
            !ORDER_STATUSES.some((status) => status === value) ||
            !isNonNegativeSafeInteger(this.filledQuantity) ||
            !isPositiveSafeInteger(this.quantity)
          ) return true;

          return (
            isOrderFillStateConsistent(value, this.filledQuantity, this.quantity) &&
            hasConsistentLifecycleMetadata(this, value)
          );
        },
        message: "status, fill quantities, and lifecycle metadata must be consistent.",
      },
    },
    idempotencyRecordId: {
      type: Schema.Types.ObjectId,
      ref: "OrderIdempotencyRecord",
      immutable: true,
    },
    rejectionCode: {
      type: String,
      maxlength: 64,
      validate: {
        validator: (value: string | undefined) => value === undefined || rejectionCodePattern.test(value),
        message: "rejectionCode must be a stable lowercase code.",
      },
    },
    execution: { type: OrderExecutionSchema, required: false },
    completedAt: { type: Date },
    rejectedAt: { type: Date },
  },
  {
    collection: "orders",
    timestamps: true,
    versionKey: false,
  },
);

OrderSchema.index(
  { userId: 1, createdAt: -1 },
  { name: "idx_orders_user_createdAt" },
);
OrderSchema.index(
  { userId: 1, status: 1, createdAt: -1 },
  { name: "idx_orders_user_status_createdAt" },
);
OrderSchema.index(
  { idempotencyRecordId: 1 },
  { unique: true, sparse: true, name: "uniq_orders_idempotency_recordId" },
);

export const Order: Model<OrderDocument> =
  (models.Order as Model<OrderDocument> | undefined) ??
  model<OrderDocument>("Order", OrderSchema);

/** Create declared order indexes without dropping or reconciling existing indexes. */
export async function ensureOrderIndexes(): Promise<void> {
  await Order.createIndexes();
}

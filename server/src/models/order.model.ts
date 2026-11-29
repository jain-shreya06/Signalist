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
  if (
    (status !== "CANCELLED" && order.cancelledAt !== undefined) ||
    (status !== "EXPIRED" && order.expiredAt !== undefined) ||
    (status !== "RECONCILIATION_REQUIRED" && order.reconciliationRequiredAt !== undefined) ||
    (order.cancelledAt !== undefined && !isValidDate(order.cancelledAt)) ||
    (order.expiredAt !== undefined && !isValidDate(order.expiredAt)) ||
    (order.reconciliationRequiredAt !== undefined && !isValidDate(order.reconciliationRequiredAt)) ||
    (status === "CANCELLED" && order.expiredAt !== undefined) ||
    (status === "EXPIRED" && order.cancelledAt !== undefined) ||
    (status === "RECONCILIATION_REQUIRED" &&
      (order.cancelledAt !== undefined || order.expiredAt !== undefined || order.reconciliationRequiredAt === undefined))
  ) return false;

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

function hasConsistentBracketMetadata(order: OrderDocument, status: string): boolean {
  const bracketFields = [
    order.bracketId,
    order.bracketRole,
    order.bracketTakeProfitOrderId,
    order.bracketStopLossOrderId,
    order.bracketParentOrderId,
    order.bracketOcoPeerOrderId,
    order.bracketActive,
  ];
  if (bracketFields.every((value) => value === undefined)) return true;
  if (order.bracketId === undefined || order.bracketRole === undefined) return false;
  if (order.bracketRole === "ENTRY") {
    return status !== "FILLED" && status !== "REJECTED" &&
      order.orderType === "LIMIT" && order.side === "BUY" &&
      order.bracketTakeProfitOrderId !== undefined && order.bracketStopLossOrderId !== undefined &&
      order.bracketParentOrderId === undefined && order.bracketOcoPeerOrderId === undefined &&
      order.bracketActive === undefined;
  }
  if (order.bracketRole === "TAKE_PROFIT") {
    return order.orderType === "LIMIT" && order.side === "SELL" && order.bracketParentOrderId !== undefined &&
      order.bracketOcoPeerOrderId !== undefined && order.bracketTakeProfitOrderId === undefined &&
      order.bracketStopLossOrderId === undefined && order.bracketActive === false &&
      order.status !== "FILLED" && order.status !== "PARTIALLY_FILLED";
  }
  if (order.bracketRole === "STOP_LOSS") {
    return order.orderType === "STOP_LOSS" && order.side === "SELL" && order.bracketParentOrderId !== undefined &&
      order.bracketOcoPeerOrderId !== undefined && order.bracketTakeProfitOrderId === undefined &&
      order.bracketStopLossOrderId === undefined && order.bracketActive === false &&
      order.status !== "FILLED" && order.status !== "PARTIALLY_FILLED";
  }
  return false;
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
    side: {
      type: String,
      required: true,
      enum: ORDER_SIDES,
      immutable: true,
      validate: {
        validator: function (this: OrderDocument, value: string): boolean {
          return this.orderType !== "STOP_LOSS" || value === "SELL";
        },
        message: "STOP_LOSS orders only support the SELL side.",
      },
    },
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
          if (this.orderType !== "LIMIT") return value === undefined;
          return isPositiveSafeInteger(value);
        },
        message: "LIMIT orders require a positive safe-integer price; other order types must omit it.",
      },
    },
    stopPricePaise: {
      type: Number,
      required: function (this: OrderDocument): boolean {
        return this.orderType === "STOP_LOSS";
      },
      validate: {
        validator: function (this: OrderDocument, value: number | undefined): boolean {
          if (this.orderType !== "STOP_LOSS") return value === undefined;
          return isPositiveSafeInteger(value);
        },
        message: "STOP_LOSS orders require a positive safe-integer stop price; other order types must omit it.",
      },
    },
    bracketId: { type: Schema.Types.ObjectId, immutable: true },
    bracketRole: { type: String, enum: ["ENTRY", "TAKE_PROFIT", "STOP_LOSS"], immutable: true },
    bracketTakeProfitOrderId: { type: Schema.Types.ObjectId, ref: "Order", immutable: true },
    bracketStopLossOrderId: { type: Schema.Types.ObjectId, ref: "Order", immutable: true },
    bracketParentOrderId: { type: Schema.Types.ObjectId, ref: "Order", immutable: true },
    bracketOcoPeerOrderId: { type: Schema.Types.ObjectId, ref: "Order", immutable: true },
    bracketActive: { type: Boolean, immutable: true },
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
            hasConsistentLifecycleMetadata(this, value) &&
            hasConsistentBracketMetadata(this, value)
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
    expiresAt: {
      type: Date,
      validate: {
        validator: function (this: OrderDocument, value: Date | undefined): boolean {
          return value === undefined || ((this.orderType === "LIMIT" || this.orderType === "STOP_LOSS") && isValidDate(value));
        },
        message: "expiresAt is only valid for a pending order and must be a valid timestamp.",
      },
    },
    cancelledAt: { type: Date },
    expiredAt: { type: Date },
    reconciliationRequiredAt: { type: Date },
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
  { userId: 1, exchange: 1, symbol: 1, createdAt: -1, _id: -1 },
  { name: "idx_orders_history_user_instrument_createdAt_id" },
);
OrderSchema.index(
  { userId: 1, status: 1, expiresAt: 1 },
  { name: "idx_orders_user_status_expiresAt" },
);
OrderSchema.index(
  { status: 1, expiresAt: 1, _id: 1 },
  { name: "idx_orders_status_expiresAt_id" },
);
OrderSchema.index(
  { status: 1, bracketRole: 1, exchange: 1, symbol: 1, orderType: 1 },
  { name: "idx_orders_conditional_instrument_status" },
);
OrderSchema.index(
  { idempotencyRecordId: 1 },
  { unique: true, sparse: true, name: "uniq_orders_idempotency_recordId" },
);
OrderSchema.index(
  { bracketId: 1, bracketRole: 1 },
  {
    unique: true,
    partialFilterExpression: { bracketId: { $exists: true } },
    name: "uniq_orders_bracket_role",
  },
);

export const Order: Model<OrderDocument> =
  (models.Order as Model<OrderDocument> | undefined) ??
  model<OrderDocument>("Order", OrderSchema);

/** Create declared order indexes without dropping or reconciling existing indexes. */
export async function ensureOrderIndexes(): Promise<void> {
  await Order.createIndexes();
}

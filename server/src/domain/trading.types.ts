import type { Types } from "mongoose";

export const EXCHANGES = ["NSE", "BSE"] as const;
export type Exchange = (typeof EXCHANGES)[number];

export const ORDER_SIDES = ["BUY", "SELL"] as const;
export type OrderSide = (typeof ORDER_SIDES)[number];

export const ORDER_TYPES = ["MARKET", "LIMIT", "STOP_LOSS"] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

export type ValidatedMarketOrderRequest = Readonly<{
  exchange: Exchange;
  symbol: string;
  side: OrderSide;
  orderType: "MARKET";
  quantity: number;
}>;

export const ORDER_STATUSES = [
  "PENDING",
  "PARTIALLY_FILLED",
  "FILLED",
  "CANCELLED",
  "REJECTED",
  "EXPIRED",
  "RECONCILIATION_REQUIRED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface Order {
  userId: string;
  exchange: Exchange;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  quantity: number;
  filledQuantity: number;
  limitPricePaise?: number;
  stopPricePaise?: number;
  bracketId?: Types.ObjectId;
  bracketRole?: "ENTRY" | "TAKE_PROFIT" | "STOP_LOSS";
  bracketTakeProfitOrderId?: Types.ObjectId;
  bracketStopLossOrderId?: Types.ObjectId;
  bracketParentOrderId?: Types.ObjectId;
  bracketOcoPeerOrderId?: Types.ObjectId;
  bracketActive?: false;
  expiresAt?: Date;
  cancelledAt?: Date;
  expiredAt?: Date;
  reconciliationRequiredAt?: Date;
  status: OrderStatus;
  idempotencyRecordId?: Types.ObjectId;
  rejectionCode?: string;
  execution?: OrderExecutionProvenance;
  completedAt?: Date;
  rejectedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderExecutionProvenance {
  executionPricePaise: number;
  currency: "INR";
  providerId: string;
  providerAt: Date;
  quoteFetchedAt: Date;
  dataMode: "realtime";
  executedAt: Date;
}

/**
 * Weighted-average accounting for future execution logic:
 * buys add gross acquisition value to costBasisPaise; partial sells remove
 * floor(costBasisPaise * soldQuantity / currentQuantity) paise using BigInt
 * arithmetic; full exits remove the entire remaining basis. Average cost is
 * derived, never authoritative.
 */
export interface Position {
  userId: string;
  exchange: Exchange;
  symbol: string;
  quantity: number;
  reservedQuantity?: number;
  costBasisPaise: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface Trade {
  userId: string;
  orderId: Types.ObjectId;
  fillSequence: number;
  exchange: Exchange;
  symbol: string;
  side: OrderSide;
  quantity: number;
  executionPricePaise: number;
  grossValuePaise: number;
  currency: "INR";
  providerId: string;
  providerAt: Date;
  quoteFetchedAt: Date;
  dataMode: "realtime";
  executedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

import { Types, type FilterQuery } from "mongoose";
import type { HistoryFilters, HistoryListQuery } from "../domain/history-query.js";
import { Order, ensureOrderIndexes, type OrderDocument } from "../models/order.model.js";
import { Trade, ensureTradeIndexes, type TradeDocument } from "../models/trade.model.js";

export type HistoryPage<T> = Readonly<{
  items: readonly T[];
  totalItems: number;
}>;

export type HistoryPersistence = Readonly<{
  prepare: () => Promise<void>;
  listOrders: (userId: string, query: HistoryListQuery) => Promise<HistoryPage<OrderDocument>>;
  findOrder: (userId: string, orderId: string) => Promise<OrderDocument | null>;
  listTrades: (userId: string, query: HistoryListQuery) => Promise<HistoryPage<TradeDocument>>;
  findTrade: (userId: string, tradeId: string) => Promise<TradeDocument | null>;
}>;

function buildOrderFilter(userId: string, filters: HistoryFilters): FilterQuery<OrderDocument> {
  const filter: FilterQuery<OrderDocument> = { userId };
  if (filters.exchange) filter.exchange = filters.exchange;
  if (filters.symbol) filter.symbol = filters.symbol;
  if (filters.side) filter.side = filters.side;
  if (filters.orderType) filter.orderType = filters.orderType;
  if (filters.status) filter.status = filters.status;
  if (filters.from || filters.to) {
    filter.createdAt = {
      ...(filters.from === undefined ? {} : { $gte: filters.from }),
      ...(filters.to === undefined ? {} : { $lte: filters.to }),
    };
  }
  return filter;
}

function buildTradeFilter(userId: string, filters: HistoryFilters): FilterQuery<TradeDocument> {
  const filter: FilterQuery<TradeDocument> = { userId };
  if (filters.exchange) filter.exchange = filters.exchange;
  if (filters.symbol) filter.symbol = filters.symbol;
  if (filters.side) filter.side = filters.side;
  if (filters.from || filters.to) {
    filter.executedAt = {
      ...(filters.from === undefined ? {} : { $gte: filters.from }),
      ...(filters.to === undefined ? {} : { $lte: filters.to }),
    };
  }
  return filter;
}

export const historyPersistence: HistoryPersistence = Object.freeze({
  async prepare() {
    await Promise.all([ensureOrderIndexes(), ensureTradeIndexes()]);
  },
  async listOrders(userId, query) {
    const filter = buildOrderFilter(userId, query.filters);
    const [items, totalItems] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(query.offset)
        .limit(query.pageSize)
        .lean()
        .exec(),
      Order.countDocuments(filter).exec(),
    ]);
    if (!Number.isSafeInteger(totalItems) || totalItems < 0) throw new Error("History count is invalid.");
    return { items: items as unknown as readonly OrderDocument[], totalItems };
  },
  async findOrder(userId, orderId) {
    return Order.findOne({ _id: new Types.ObjectId(orderId), userId }).lean().exec() as unknown as Promise<OrderDocument | null>;
  },
  async listTrades(userId, query) {
    const filter = buildTradeFilter(userId, query.filters);
    const [items, totalItems] = await Promise.all([
      Trade.find(filter)
        .sort({ executedAt: -1, _id: -1 })
        .skip(query.offset)
        .limit(query.pageSize)
        .lean()
        .exec(),
      Trade.countDocuments(filter).exec(),
    ]);
    if (!Number.isSafeInteger(totalItems) || totalItems < 0) throw new Error("History count is invalid.");
    return { items: items as unknown as readonly TradeDocument[], totalItems };
  },
  async findTrade(userId, tradeId) {
    return Trade.findOne({ _id: new Types.ObjectId(tradeId), userId }).lean().exec() as unknown as Promise<TradeDocument | null>;
  },
});
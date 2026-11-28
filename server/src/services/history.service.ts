import { parseHistoryQuery, type HistoryResource } from "../domain/history-query.js";
import type { OrderDocument } from "../models/order.model.js";
import type { TradeDocument } from "../models/trade.model.js";
import type { HistoryPersistence } from "./history-persistence.service.js";

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

export type HistoryOperationResult<T> =
  | Readonly<{ kind: "listed"; items: readonly T[]; page: number; pageSize: number; totalItems: number; totalPages: number }>
  | Readonly<{ kind: "found"; item: T }>
  | Readonly<{ kind: "not_found" }>
  | Readonly<{ kind: "invalid_user" }>
  | Readonly<{ kind: "invalid_id" }>
  | Readonly<{ kind: "invalid_query"; error: string }>
  | Readonly<{ kind: "unavailable" }>;

export type HistoryService = Readonly<{
  listOrders: (userId: unknown, query: unknown) => Promise<HistoryOperationResult<OrderDocument>>;
  getOrder: (userId: unknown, orderId: unknown) => Promise<HistoryOperationResult<OrderDocument>>;
  listTrades: (userId: unknown, query: unknown) => Promise<HistoryOperationResult<TradeDocument>>;
  getTrade: (userId: unknown, tradeId: unknown) => Promise<HistoryOperationResult<TradeDocument>>;
}>;

export function createHistoryService(dependencies: {
  persistence: HistoryPersistence;
  refreshExpiredOrders: (userId: string) => Promise<{ kind: string }>;
}): HistoryService {
  let preparation: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    preparation ??= dependencies.persistence.prepare().catch((error: unknown) => {
      preparation = null;
      throw error;
    });
    await preparation;
  }

  async function list<T extends OrderDocument | TradeDocument>(
    resource: HistoryResource,
    userId: unknown,
    rawQuery: unknown,
  ): Promise<HistoryOperationResult<T>> {
    if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
      return { kind: "invalid_user" };
    }
    const parsed = parseHistoryQuery(rawQuery, resource);
    if (!parsed.success) return { kind: "invalid_query", error: parsed.error };
    try {
      await prepare();
      if (resource === "orders") {
        const expiry = await dependencies.refreshExpiredOrders(userId);
        if (expiry.kind !== "processed") return { kind: "unavailable" };
      }
      const page = resource === "orders"
        ? await dependencies.persistence.listOrders(userId, parsed.query)
        : await dependencies.persistence.listTrades(userId, parsed.query);
      return {
        kind: "listed",
        items: page.items as readonly T[],
        page: parsed.query.page,
        pageSize: parsed.query.pageSize,
        totalItems: page.totalItems,
        totalPages: Math.ceil(page.totalItems / parsed.query.pageSize),
      };
    } catch {
      return { kind: "unavailable" };
    }
  }

  async function find<T extends OrderDocument | TradeDocument>(
    userId: unknown,
    id: unknown,
    resource: "orders" | "trades",
  ): Promise<HistoryOperationResult<T>> {
    if (typeof userId !== "string" || userId.trim().length === 0 || userId.length > 255) {
      return { kind: "invalid_user" };
    }
    if (typeof id !== "string" || !OBJECT_ID_PATTERN.test(id)) return { kind: "invalid_id" };
    try {
      await prepare();
      if (resource === "orders") {
        const expiry = await dependencies.refreshExpiredOrders(userId);
        if (expiry.kind !== "processed") return { kind: "unavailable" };
      }
      const item = resource === "orders"
        ? await dependencies.persistence.findOrder(userId, id)
        : await dependencies.persistence.findTrade(userId, id);
      return item ? { kind: "found", item: item as T } : { kind: "not_found" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  return Object.freeze({
    listOrders: (userId, query) => list<OrderDocument>("orders", userId, query),
    getOrder: (userId, orderId) => find<OrderDocument>(userId, orderId, "orders"),
    listTrades: (userId, query) => list<TradeDocument>("trades", userId, query),
    getTrade: (userId, tradeId) => find<TradeDocument>(userId, tradeId, "trades"),
  });
}
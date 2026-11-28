import assert from "node:assert/strict";
import test from "node:test";
import { Order } from "../server/src/models/order.model.ts";
import { Trade } from "../server/src/models/trade.model.ts";
import { historyPersistence } from "../server/src/services/history-persistence.service.ts";
import { parseHistoryQuery } from "../server/src/domain/history-query.ts";

function parsedQuery(value: Record<string, string>, resource: "orders" | "trades") {
  const result = parseHistoryQuery(value, resource);
  assert.equal(result.success, true);
  if (!result.success) throw new Error("History test query must be valid.");
  return result.query;
}

test("database-backed history queries scope ownership, filter in MongoDB, and paginate in stable order", async () => {
  const originalOrderFind = Order.find;
  const originalOrderCount = Order.countDocuments;
  const originalTradeFind = Trade.find;
  const originalTradeCount = Trade.countDocuments;
  const calls: Array<{ resource: string; filter: unknown; sort?: unknown; skip?: number; limit?: number }> = [];

  function makeQuery(resource: string, filter: unknown) {
    const call: { resource: string; filter: unknown; sort?: unknown; skip?: number; limit?: number } = { resource, filter };
    calls.push(call);
    const query = {
      sort(value: unknown) { call.sort = value; return query; },
      skip(value: number) { call.skip = value; return query; },
      limit(value: number) { call.limit = value; return query; },
      lean() { return query; },
      async exec() { return []; },
    };
    return query;
  }

  try {
    Order.find = ((filter: unknown) => makeQuery("orders", filter)) as typeof Order.find;
    Order.countDocuments = ((filter: unknown) => {
      calls.push({ resource: "orderCount", filter });
      return { exec: async () => 0 } as ReturnType<typeof Order.countDocuments>;
    }) as typeof Order.countDocuments;
    Trade.find = ((filter: unknown) => makeQuery("trades", filter)) as typeof Trade.find;
    Trade.countDocuments = ((filter: unknown) => {
      calls.push({ resource: "tradeCount", filter });
      return { exec: async () => 0 } as ReturnType<typeof Trade.countDocuments>;
    }) as typeof Trade.countDocuments;

    const orderQuery = parsedQuery({ page: "3", pageSize: "10", status: "CANCELLED", exchange: "NSE", symbol: "ITC", from: "2026-02-01", to: "2026-02-10" }, "orders");
    const orderPage = await historyPersistence.listOrders("owner-1", orderQuery);
    assert.deepEqual(orderPage, { items: [], totalItems: 0 });

    const tradeQuery = parsedQuery({ page: "2", pageSize: "5", exchange: "BSE", symbol: "INFY", side: "SELL", from: "2026-03-01" }, "trades");
    const tradePage = await historyPersistence.listTrades("owner-2", tradeQuery);
    assert.deepEqual(tradePage, { items: [], totalItems: 0 });

    assert.deepEqual(calls[0]?.filter, {
      userId: "owner-1",
      exchange: "NSE",
      symbol: "ITC",
      status: "CANCELLED",
      createdAt: { $gte: new Date("2026-02-01T00:00:00.000Z"), $lte: new Date("2026-02-10T23:59:59.999Z") },
    });
    assert.deepEqual(calls[0]?.sort, { createdAt: -1, _id: -1 });
    assert.equal(calls[0]?.skip, 20);
    assert.equal(calls[0]?.limit, 10);
    assert.deepEqual(calls[1]?.filter, calls[0]?.filter);
    assert.deepEqual(calls[2]?.filter, {
      userId: "owner-2",
      exchange: "BSE",
      symbol: "INFY",
      side: "SELL",
      executedAt: { $gte: new Date("2026-03-01T00:00:00.000Z") },
    });
    assert.deepEqual(calls[2]?.sort, { executedAt: -1, _id: -1 });
    assert.equal(calls[2]?.skip, 5);
    assert.equal(calls[2]?.limit, 5);
    assert.deepEqual(calls[3]?.filter, calls[2]?.filter);
  } finally {
    Order.find = originalOrderFind;
    Order.countDocuments = originalOrderCount;
    Trade.find = originalTradeFind;
    Trade.countDocuments = originalTradeCount;
  }
});
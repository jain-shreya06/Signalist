import assert from "node:assert/strict";
import test from "node:test";
import {
  MarketOrderApiError,
  submitMarketOrder,
} from "../client/src/orders/market-order-api.ts";
import {
  clearOrderRetryKey,
  getOrCreateOrderRetryKey,
  isDefinitiveOrderRejection,
  type OrderRetryLockManager,
  type OrderRetryStorage,
} from "../client/src/orders/order-retry-storage.ts";

class MemoryOrderRetryStorage implements OrderRetryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const request = {
  exchange: "NSE" as const,
  symbol: "RELIANCE",
  side: "BUY" as const,
  orderType: "MARKET" as const,
  quantity: 2,
};

test("market order submission uses the selected side and idempotency key", async () => {
  let url = "";
  let init: RequestInit | undefined;
  const receipt = await submitMarketOrder(request, "a".repeat(32), async (input, options) => {
    url = String(input);
    init = options;
    return jsonResponse({
      status: "completed",
      replayed: false,
      order: { id: "order-1", status: "FILLED", exchange: "NSE", symbol: "RELIANCE", side: "BUY", quantity: 2 },
      execution: {
        tradeId: "trade-1",
        pricePaise: 1_000,
        grossValuePaise: 2_000,
        executedAt: "2026-01-03T10:00:00.000Z",
      },
    }, 201);
  });

  assert.equal(url, "/api/orders/buy");
  assert.equal(init?.credentials, "include");
  assert.equal((init?.headers as Record<string, string>)["Idempotency-Key"], "a".repeat(32));
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.replayed, false);
  if (!receipt.replayed) assert.equal(receipt.grossValuePaise, 2_000);
});

test("uncertain market execution responses remain distinguishable for safe retry", async () => {
  await assert.rejects(
    submitMarketOrder(request, "b".repeat(32), async () =>
      jsonResponse({ status: "unknown", error: "execution_outcome_unknown" }, 503)),
    (error: unknown) =>
      error instanceof MarketOrderApiError &&
      error.code === "execution_outcome_unknown" &&
      error.status === 503,
  );
});

test("a completed response without authoritative execution data is rejected", async () => {
  await assert.rejects(
    submitMarketOrder(request, "c".repeat(32), async () =>
      jsonResponse({ status: "completed", replayed: false }, 201)),
    (error: unknown) =>
      error instanceof MarketOrderApiError && error.code === "invalid_response",
  );
});

test("order retry keys persist by user and exact request until safely cleared", async () => {
  const storage = new MemoryOrderRetryStorage();
  const fingerprint = JSON.stringify(request);
  let generated = 0;
  let lockCalls = 0;
  const lockManager: OrderRetryLockManager = {
    request: async (_name, _options, callback) => {
      lockCalls += 1;
      return callback();
    },
  };
  const createKey = () => {
    generated += 1;
    return String(generated).padStart(32, "0");
  };

  const first = await getOrCreateOrderRetryKey("user-a", fingerprint, createKey, storage, lockManager);
  const recovered = await getOrCreateOrderRetryKey("user-a", fingerprint, createKey, storage, lockManager);
  const otherUser = await getOrCreateOrderRetryKey("user-b", fingerprint, createKey, storage, lockManager);
  assert.deepEqual(first, { kind: "ready", key: "0".repeat(31) + "1" });
  assert.deepEqual(recovered, first);
  assert.equal(generated, 2);
  assert.equal(lockCalls, 3);
  assert.notDeepEqual(otherUser, first);
  assert.equal(clearOrderRetryKey("user-a", fingerprint, "f".repeat(32), storage), false);
  assert.equal(clearOrderRetryKey("user-a", fingerprint, first.kind === "ready" ? first.key : "", storage), true);
  assert.equal(isDefinitiveOrderRejection(422, "insufficient_buying_power"), true);
  assert.equal(isDefinitiveOrderRejection(503, "execution_outcome_unknown"), false);
  assert.equal(isDefinitiveOrderRejection(200, "invalid_response"), false);
});

test("order retry key creation fails closed without cross-tab locking", async () => {
  const result = await getOrCreateOrderRetryKey(
    "user-a",
    JSON.stringify(request),
    () => "a".repeat(32),
    new MemoryOrderRetryStorage(),
    undefined,
  );
  assert.deepEqual(result, { kind: "unavailable" });
});

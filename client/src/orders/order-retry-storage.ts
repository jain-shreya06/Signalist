const STORAGE_PREFIX = "signalist.pending-order-retry.v1:";
const IDEMPOTENCY_KEY_PATTERN = /^[a-f\d]{32}$/;
const DEFINITIVE_REJECTION_CODES = new Set([
  "invalid_order_request",
  "invalid_bracket_request",
  "wrong_order_side",
  "unsupported_instrument",
  "quote_not_eligible",
  "quote_unavailable",
  "market_closed",
  "non_trading_day",
  "session_not_eligible",
  "insufficient_buying_power",
  "insufficient_available_shares",
  "invalid_execution_value",
  "order_rejected",
  "unsupported_bracket_entry_side",
  "unsupported_stop_loss_side",
  "insufficient_virtual_cash",
  "insufficient_position_quantity",
  "expiry_not_future",
]);

export type OrderRetryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type OrderRetryKeyResult =
  | Readonly<{ kind: "ready"; key: string }>
  | Readonly<{ kind: "unavailable" }>;

export type OrderRetryLockManager = Readonly<{
  request: (
    name: string,
    options: Readonly<{ mode: "exclusive" }>,
    callback: () => OrderRetryKeyResult | Promise<OrderRetryKeyResult>,
  ) => Promise<OrderRetryKeyResult>;
}>;

function isValidIdentity(userId: string, fingerprint: string): boolean {
  return userId.trim().length > 0 && userId.length <= 255 && fingerprint.length > 0;
}

function storageKey(userId: string, fingerprint: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(fingerprint)}`;
}

function browserStorage(): OrderRetryStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function browserLockManager(): OrderRetryLockManager | undefined {
  try {
    const locks = globalThis.navigator.locks;
    return {
      request: (name, options, callback) => locks.request(name, options, callback),
    };
  } catch {
    return undefined;
  }
}

export async function getOrCreateOrderRetryKey(
  userId: string,
  fingerprint: string,
  createKey: () => string,
  storage: OrderRetryStorage | undefined = browserStorage(),
  lockManager: OrderRetryLockManager | undefined = browserLockManager(),
): Promise<OrderRetryKeyResult> {
  if (!isValidIdentity(userId, fingerprint) || !storage || !lockManager) {
    return { kind: "unavailable" };
  }
  const key = storageKey(userId, fingerprint);
  try {
    return await lockManager.request(`signalist-order-retry:${key}`, { mode: "exclusive" }, () => {
      try {
        const existingKey = storage.getItem(key);
        if (existingKey !== null) {
          return IDEMPOTENCY_KEY_PATTERN.test(existingKey)
            ? { kind: "ready", key: existingKey }
            : { kind: "unavailable" };
        }

        const createdKey = createKey();
        if (!IDEMPOTENCY_KEY_PATTERN.test(createdKey)) return { kind: "unavailable" };
        storage.setItem(key, createdKey);
        const persistedKey = storage.getItem(key);
        return persistedKey && IDEMPOTENCY_KEY_PATTERN.test(persistedKey)
          ? { kind: "ready", key: persistedKey }
          : { kind: "unavailable" };
      } catch {
        return { kind: "unavailable" };
      }
    });
  } catch {
    return { kind: "unavailable" };
  }
}

export function clearOrderRetryKey(
  userId: string,
  fingerprint: string,
  expectedKey: string,
  storage: OrderRetryStorage | undefined = browserStorage(),
): boolean {
  if (!isValidIdentity(userId, fingerprint) || !IDEMPOTENCY_KEY_PATTERN.test(expectedKey) || !storage) return false;
  try {
    const key = storageKey(userId, fingerprint);
    const currentKey = storage.getItem(key);
    if (currentKey === null) return true;
    if (currentKey !== expectedKey) return false;
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function isDefinitiveOrderRejection(status: number, code: string): boolean {
  return (status === 400 || status === 422) && DEFINITIVE_REJECTION_CODES.has(code);
}

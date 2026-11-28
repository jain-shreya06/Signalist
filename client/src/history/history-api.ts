import { normalizeInstrumentIdentity, type InstrumentIdentity } from "../market-data/market-data-api";
import { parseLimitOrder, type LimitOrder } from "../orders/limit-orders-api";

export const HISTORY_PAGE_SIZE = 20;

export type OrderHistoryItem = Readonly<LimitOrder & {
  remainingQuantity: number;
  completedAt: string | null;
  rejectedAt: string | null;
}>;

export type TradeHistoryItem = Readonly<{
  id: string;
  orderId: string;
  fillSequence: number;
  exchange: InstrumentIdentity["exchange"];
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  executionPricePaise: number;
  grossValuePaise: number;
  currency: "INR";
  executedAt: string;
}>;

export type HistoryPage<T> = Readonly<{
  items: readonly T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}>;

export type HistoryFilters = Readonly<{
  exchange?: InstrumentIdentity["exchange"];
  symbol?: string;
  side?: "BUY" | "SELL";
  orderType?: "MARKET" | "LIMIT" | "STOP_LOSS";
  status?: LimitOrder["status"];
  from?: string;
  to?: string;
}>;

export class HistoryApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "HistoryApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

const OBJECT_ID = /^[a-f\d]{24}$/i;
const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isDateString(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isOptionalDate(value: unknown): value is string | null {
  return value === null || isDateString(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseOrderHistoryItem(value: unknown): OrderHistoryItem | null {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "id", "exchange", "symbol", "side", "orderType", "quantity", "filledQuantity", "remainingQuantity",
    "limitPricePaise", "stopPricePaise", "bracketId", "bracketRole", "bracketTakeProfitOrderId",
    "bracketStopLossOrderId", "bracketParentOrderId", "bracketOcoPeerOrderId", "bracketActive", "status",
    "expiresAt", "completedAt", "cancelledAt", "expiredAt", "rejectedAt", "createdAt", "updatedAt",
  ])) return null;
  const order = parseLimitOrder(value);
  if (
    !order ||
    !Number.isSafeInteger(value.remainingQuantity) ||
    value.remainingQuantity !== order.quantity - order.filledQuantity ||
    !isOptionalDate(value.completedAt) ||
    !isOptionalDate(value.rejectedAt)
  ) return null;
  return {
    ...order,
    remainingQuantity: value.remainingQuantity as number,
    completedAt: value.completedAt,
    rejectedAt: value.rejectedAt,
  };
}

export function parseTradeHistoryItem(value: unknown): TradeHistoryItem | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "id", "orderId", "fillSequence", "exchange", "symbol", "side", "quantity", "executionPricePaise",
      "grossValuePaise", "currency", "executedAt",
    ]) ||
    typeof value.id !== "string" || !OBJECT_ID.test(value.id) ||
    typeof value.orderId !== "string" || !OBJECT_ID.test(value.orderId)
  ) return null;
  const instrument = normalizeInstrumentIdentity(value);
  if (
    !instrument ||
    (value.side !== "BUY" && value.side !== "SELL") ||
    !isPositiveSafeInteger(value.fillSequence) ||
    !isPositiveSafeInteger(value.quantity) ||
    !isPositiveSafeInteger(value.executionPricePaise) ||
    !isPositiveSafeInteger(value.grossValuePaise) ||
    value.currency !== "INR" ||
    !isDateString(value.executedAt)
  ) return null;

  const grossValue = BigInt(value.quantity) * BigInt(value.executionPricePaise);
  if (grossValue > BigInt(Number.MAX_SAFE_INTEGER) || grossValue !== BigInt(value.grossValuePaise)) return null;

  return {
    id: value.id as string,
    orderId: value.orderId as string,
    fillSequence: value.fillSequence,
    ...instrument,
    side: value.side,
    quantity: value.quantity,
    executionPricePaise: value.executionPricePaise,
    grossValuePaise: value.grossValuePaise,
    currency: "INR",
    executedAt: value.executedAt,
  };
}

function makeSearchParams(page: number, filters: HistoryFilters): URLSearchParams {
  const params = new URLSearchParams({ page: String(page), pageSize: String(HISTORY_PAGE_SIZE) });
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value === "string" && value.trim() !== "") params.set(key, value.trim());
  }
  return params;
}

async function fetchHistoryPage<T>(input: {
  resource: "orders" | "trades";
  page: number;
  filters: HistoryFilters;
  parseItem: (value: unknown) => T | null;
  fetcher: typeof fetch;
  signal?: AbortSignal;
}): Promise<HistoryPage<T>> {
  const { resource, page, filters, parseItem, fetcher, signal } = input;
  const params = makeSearchParams(page, filters);
  let response: Response;
  try {
    response = await fetcher(`/api/history/${resource}?${params.toString()}`, {
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new HistoryApiError("network_error", 0);
  }

  if (response.status === 401) throw new HistoryApiError("unauthorized", response.status);
  if (response.status === 503) throw new HistoryApiError("unavailable", response.status);
  if (!response.ok) throw new HistoryApiError("history_request_failed", response.status);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new HistoryApiError("invalid_response", response.status);
  }

  if (!isRecord(payload) || !Array.isArray(payload.items) || !isRecord(payload.pagination)) {
    throw new HistoryApiError("invalid_response", response.status);
  }
  const pagination = payload.pagination;
  const { pageSize, totalItems, totalPages } = pagination;
  if (
    pagination.page !== page ||
    pageSize !== HISTORY_PAGE_SIZE ||
    typeof totalItems !== "number" || !Number.isSafeInteger(totalItems) || totalItems < 0 ||
    typeof totalPages !== "number" || !Number.isSafeInteger(totalPages) ||
    totalPages !== Math.ceil(totalItems / HISTORY_PAGE_SIZE) ||
    payload.items.length > HISTORY_PAGE_SIZE
  ) throw new HistoryApiError("invalid_response", response.status);

  const items = payload.items.map(parseItem);
  if (items.some((item) => item === null)) throw new HistoryApiError("invalid_response", response.status);
  return {
    items: items as T[],
    page,
    pageSize: HISTORY_PAGE_SIZE,
    totalItems,
    totalPages,
  };
}

export function fetchOrderHistory(
  page: number,
  filters: HistoryFilters = {},
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<HistoryPage<OrderHistoryItem>> {
  return fetchHistoryPage({ resource: "orders", page, filters, parseItem: parseOrderHistoryItem, fetcher, signal });
}

export function fetchTradeHistory(
  page: number,
  filters: HistoryFilters = {},
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<HistoryPage<TradeHistoryItem>> {
  return fetchHistoryPage({ resource: "trades", page, filters, parseItem: parseTradeHistoryItem, fetcher, signal });
}
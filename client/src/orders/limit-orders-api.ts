import { MARKET_DATA_EXCHANGES, normalizeInstrumentIdentity, type InstrumentIdentity } from "../market-data/market-data-api";

export type LimitOrderStatus = "PENDING" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED" | "REJECTED" | "EXPIRED" | "RECONCILIATION_REQUIRED";
export type ConditionalOrderMonitoringStatus =
  | "not_applicable"
  | "worker_disabled"
  | "provider_unavailable"
  | "provider_disconnected"
  | "not_currently_subscribed"
  | "waiting_for_fresh_quote"
  | "fresh_data_available"
  | "status_unavailable";

export type LimitOrder = Readonly<{
  id: string;
  exchange: InstrumentIdentity["exchange"];
  symbol: string;
  side: "BUY" | "SELL";
  orderType: "MARKET" | "LIMIT" | "STOP_LOSS";
  quantity: number;
  filledQuantity: number;
  limitPricePaise: number | null;
  stopPricePaise: number | null;
  bracketId: string | null;
  bracketRole: "ENTRY" | "TAKE_PROFIT" | "STOP_LOSS" | null;
  bracketTakeProfitOrderId: string | null;
  bracketStopLossOrderId: string | null;
  bracketParentOrderId: string | null;
  bracketOcoPeerOrderId: string | null;
  bracketActive: boolean | null;
  status: LimitOrderStatus;
  conditionalMonitoringStatus: ConditionalOrderMonitoringStatus;
  expiresAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  reconciliationRequiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type BracketOrder = Readonly<{
  id: string;
  entryOrder: LimitOrder;
  takeProfitOrder: LimitOrder;
  stopLossOrder: LimitOrder;
}>;

export class LimitOrderApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "LimitOrderApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ORDER_ID = /^[a-f\d]{24}$/i;

function isDateString(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isOptionalDate(value: unknown): value is string | null {
  return value === null || isDateString(value);
}

function isOptionalPositivePaise(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

export function normalizeLimitOrderInstrument(value: unknown): InstrumentIdentity | null {
  return normalizeInstrumentIdentity(value);
}

export function parseLimitOrder(value: unknown): LimitOrder | null {
  if (!isRecord(value)) return null;
  const instrument = normalizeLimitOrderInstrument(value);
  const statuses: readonly string[] = ["PENDING", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED", "RECONCILIATION_REQUIRED"];
  const optionalOrderId = (id: unknown): id is string | null => id === null || (typeof id === "string" && ORDER_ID.test(id));
  const roles: readonly string[] = ["ENTRY", "TAKE_PROFIT", "STOP_LOSS"];
  const bracketRole = value.bracketRole;
  const bracketId = value.bracketId;
  const bracketTakeProfitOrderId = value.bracketTakeProfitOrderId;
  const bracketStopLossOrderId = value.bracketStopLossOrderId;
  const bracketParentOrderId = value.bracketParentOrderId;
  const bracketOcoPeerOrderId = value.bracketOcoPeerOrderId;
  const bracketActive = value.bracketActive;
  const monitoringStatuses: readonly string[] = [
    "not_applicable",
    "worker_disabled",
    "provider_unavailable",
    "provider_disconnected",
    "not_currently_subscribed",
    "waiting_for_fresh_quote",
    "fresh_data_available",
    "status_unavailable",
  ];
  const conditionalMonitoringStatus = value.conditionalMonitoringStatus ?? "status_unavailable";
  const bracketMetadataValid = bracketRole === null
    ? bracketId === null && bracketTakeProfitOrderId === null && bracketStopLossOrderId === null &&
      bracketParentOrderId === null && bracketOcoPeerOrderId === null && bracketActive === null
    : roles.includes(String(bracketRole)) && typeof bracketId === "string" && ORDER_ID.test(bracketId) &&
      optionalOrderId(bracketTakeProfitOrderId) && optionalOrderId(bracketStopLossOrderId) &&
      optionalOrderId(bracketParentOrderId) && optionalOrderId(bracketOcoPeerOrderId) &&
      ((bracketRole === "ENTRY" && bracketTakeProfitOrderId !== null && bracketStopLossOrderId !== null &&
        bracketParentOrderId === null && bracketOcoPeerOrderId === null && bracketActive === null) ||
        ((bracketRole === "TAKE_PROFIT" || bracketRole === "STOP_LOSS") &&
          bracketTakeProfitOrderId === null && bracketStopLossOrderId === null &&
          bracketParentOrderId !== null && bracketOcoPeerOrderId !== null && bracketActive === false));
  if (
    !instrument || typeof value.id !== "string" || !ORDER_ID.test(value.id) ||
    (value.side !== "BUY" && value.side !== "SELL") ||
    (value.orderType !== "MARKET" && value.orderType !== "LIMIT" && value.orderType !== "STOP_LOSS") ||
    (value.orderType === "STOP_LOSS" && value.side !== "SELL") ||
    typeof value.quantity !== "number" || !Number.isSafeInteger(value.quantity) || value.quantity <= 0 ||
    typeof value.filledQuantity !== "number" || !Number.isSafeInteger(value.filledQuantity) ||
    value.filledQuantity < 0 || value.filledQuantity > value.quantity ||
    !statuses.includes(String(value.status)) ||
    !monitoringStatuses.includes(String(conditionalMonitoringStatus)) ||
    !isOptionalPositivePaise(value.limitPricePaise) || !isOptionalPositivePaise(value.stopPricePaise) ||
    (value.orderType === "LIMIT" && value.limitPricePaise === null) ||
    (value.orderType !== "LIMIT" && value.limitPricePaise !== null) ||
    (value.orderType === "STOP_LOSS" && value.stopPricePaise === null) ||
    (value.orderType !== "STOP_LOSS" && value.stopPricePaise !== null) ||
    !isOptionalDate(value.expiresAt) || !isOptionalDate(value.cancelledAt) || !isOptionalDate(value.expiredAt) ||
    !isOptionalDate(value.reconciliationRequiredAt) ||
    (value.status === "RECONCILIATION_REQUIRED" && value.reconciliationRequiredAt === null) ||
    (value.status !== "RECONCILIATION_REQUIRED" && value.reconciliationRequiredAt !== null) ||
    (value.status === "RECONCILIATION_REQUIRED" &&
      (value.filledQuantity !== 0 || value.orderType === "MARKET")) ||
    !bracketMetadataValid ||
    !isDateString(value.createdAt) || !isDateString(value.updatedAt)
  ) return null;

  return {
    id: value.id,
    ...instrument,
    side: value.side,
    orderType: value.orderType,
    quantity: value.quantity,
    filledQuantity: value.filledQuantity,
    limitPricePaise: value.limitPricePaise,
    stopPricePaise: value.stopPricePaise,
    bracketId: bracketId as string | null,
    bracketRole: bracketRole as LimitOrder["bracketRole"],
    bracketTakeProfitOrderId: bracketTakeProfitOrderId as string | null,
    bracketStopLossOrderId: bracketStopLossOrderId as string | null,
    bracketParentOrderId: bracketParentOrderId as string | null,
    bracketOcoPeerOrderId: bracketOcoPeerOrderId as string | null,
    bracketActive: bracketActive as boolean | null,
    status: value.status as LimitOrderStatus,
    conditionalMonitoringStatus: conditionalMonitoringStatus as ConditionalOrderMonitoringStatus,
    expiresAt: value.expiresAt,
    cancelledAt: value.cancelledAt,
    expiredAt: value.expiredAt,
    reconciliationRequiredAt: value.reconciliationRequiredAt,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function parseRupeesToPaise(value: string): number | null {
  const clean = value.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(clean)) return null;
  const [rupees = "0", fractional = ""] = clean.split(".");
  const paise = BigInt(rupees) * 100n + BigInt(fractional.padEnd(2, "0"));
  return paise > 0n && paise <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(paise) : null;
}

export function createOrderIdempotencyKey(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "");
}

async function requestJson(fetcher: typeof fetch, url: string, init?: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json", ...init?.headers },
    });
  } catch {
    throw new LimitOrderApiError("network_error", 0);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new LimitOrderApiError("invalid_response", response.status);
  }
  if (!response.ok) {
    const code = isRecord(payload) && typeof payload.error === "string" ? payload.error : "http_error";
    throw new LimitOrderApiError(code, response.status);
  }
  if (response.status === 202 && isRecord(payload) && payload.status === "in_progress") {
    throw new LimitOrderApiError("request_in_progress", 202);
  }
  return payload;
}

export async function fetchOrders(fetcher: typeof fetch = fetch): Promise<LimitOrder[]> {
  const payload = await requestJson(fetcher, "/api/orders", { method: "GET" });
  if (!isRecord(payload) || !Array.isArray(payload.orders)) throw new LimitOrderApiError("invalid_response", 200);
  const orders = payload.orders.map(parseLimitOrder);
  if (orders.some((order) => order === null)) throw new LimitOrderApiError("invalid_response", 200);
  const parsedOrders = orders as LimitOrder[];
  const bracketGroups = new Map<string, LimitOrder[]>();
  for (const order of parsedOrders) {
    if (order.bracketId === null) continue;
    const group = bracketGroups.get(order.bracketId) ?? [];
    group.push(order);
    bracketGroups.set(order.bracketId, group);
  }
  for (const [id, group] of bracketGroups) {
    const entryOrder = group.find((order) => order.bracketRole === "ENTRY");
    const takeProfitOrder = group.find((order) => order.bracketRole === "TAKE_PROFIT");
    const stopLossOrder = group.find((order) => order.bracketRole === "STOP_LOSS");
    if (!entryOrder || !takeProfitOrder || !stopLossOrder || group.length !== 3 ||
      !parseBracketOrder({ id, entryOrder, takeProfitOrder, stopLossOrder })) {
      throw new LimitOrderApiError("invalid_response", 200);
    }
  }
  return parsedOrders;
}

export async function submitLimitOrder(
  input: Readonly<{
    exchange: InstrumentIdentity["exchange"];
    symbol: string;
    side: "BUY" | "SELL";
    quantity: number;
    limitPricePaise: number;
    expiresAt?: string;
  }>,
  idempotencyKey: string,
  fetcher: typeof fetch = fetch,
): Promise<{ order: LimitOrder; replayed: boolean }> {
  const payload = await requestJson(fetcher, "/api/orders/limit", {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ ...input, orderType: "LIMIT" }),
  });
  if (!isRecord(payload)) throw new LimitOrderApiError("invalid_response", 201);
  const order = parseLimitOrder(payload.order);
  if (!order) throw new LimitOrderApiError("invalid_response", 201);
  return { order, replayed: payload.replayed === true };
}

export async function submitStopLossOrder(
  input: Readonly<{
    exchange: InstrumentIdentity["exchange"];
    symbol: string;
    quantity: number;
    stopPricePaise: number;
    expiresAt?: string;
  }>,
  idempotencyKey: string,
  fetcher: typeof fetch = fetch,
): Promise<{ order: LimitOrder; replayed: boolean }> {
  const payload = await requestJson(fetcher, "/api/orders/stop-loss", {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ ...input, side: "SELL", orderType: "STOP_LOSS" }),
  });
  if (!isRecord(payload)) throw new LimitOrderApiError("invalid_response", 201);
  const order = parseLimitOrder(payload.order);
  if (!order) throw new LimitOrderApiError("invalid_response", 201);
  return { order, replayed: payload.replayed === true };
}

export async function submitBracketOrder(
  input: Readonly<{
    exchange: InstrumentIdentity["exchange"];
    symbol: string;
    quantity: number;
    entryLimitPricePaise: number;
    takeProfitPricePaise: number;
    stopPricePaise: number;
    expiresAt?: string;
  }>,
  idempotencyKey: string,
  fetcher: typeof fetch = fetch,
): Promise<{ bracket: BracketOrder; replayed: boolean }> {
  const payload = await requestJson(fetcher, "/api/orders/brackets", {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ ...input, side: "BUY", orderType: "BRACKET" }),
  });
  if (!isRecord(payload)) throw new LimitOrderApiError("invalid_response", 201);
  const bracket = parseBracketOrder(payload.bracket);
  if (!bracket) throw new LimitOrderApiError("invalid_response", 201);
  return { bracket, replayed: payload.replayed === true };
}

export async function fetchBracket(bracketId: string, fetcher: typeof fetch = fetch): Promise<BracketOrder> {
  if (!ORDER_ID.test(bracketId)) throw new LimitOrderApiError("invalid_bracket_id", 400);
  const payload = await requestJson(fetcher, `/api/orders/brackets/${encodeURIComponent(bracketId)}`, { method: "GET" });
  if (!isRecord(payload)) throw new LimitOrderApiError("invalid_response", 200);
  const bracket = parseBracketOrder(payload.bracket);
  if (!bracket) throw new LimitOrderApiError("invalid_response", 200);
  return bracket;
}

function parseBracketOrder(value: unknown): BracketOrder | null {
  if (!isRecord(value) || typeof value.id !== "string" || !ORDER_ID.test(value.id)) return null;
  const entryOrder = parseLimitOrder(value.entryOrder);
  const takeProfitOrder = parseLimitOrder(value.takeProfitOrder);
  const stopLossOrder = parseLimitOrder(value.stopLossOrder);
  if (
    !entryOrder || !takeProfitOrder || !stopLossOrder ||
    entryOrder.bracketId !== value.id || takeProfitOrder.bracketId !== value.id || stopLossOrder.bracketId !== value.id ||
    entryOrder.bracketRole !== "ENTRY" || takeProfitOrder.bracketRole !== "TAKE_PROFIT" || stopLossOrder.bracketRole !== "STOP_LOSS" ||
    entryOrder.bracketTakeProfitOrderId !== takeProfitOrder.id || entryOrder.bracketStopLossOrderId !== stopLossOrder.id ||
    takeProfitOrder.bracketParentOrderId !== entryOrder.id || stopLossOrder.bracketParentOrderId !== entryOrder.id ||
    takeProfitOrder.bracketOcoPeerOrderId !== stopLossOrder.id || stopLossOrder.bracketOcoPeerOrderId !== takeProfitOrder.id ||
    entryOrder.exchange !== takeProfitOrder.exchange || entryOrder.exchange !== stopLossOrder.exchange ||
    entryOrder.symbol !== takeProfitOrder.symbol || entryOrder.symbol !== stopLossOrder.symbol ||
    entryOrder.quantity !== takeProfitOrder.quantity || entryOrder.quantity !== stopLossOrder.quantity ||
    entryOrder.side !== "BUY" || takeProfitOrder.side !== "SELL" || stopLossOrder.side !== "SELL" ||
    entryOrder.filledQuantity !== 0 || takeProfitOrder.filledQuantity !== 0 || stopLossOrder.filledQuantity !== 0 ||
    entryOrder.status !== takeProfitOrder.status || entryOrder.status !== stopLossOrder.status ||
    takeProfitOrder.bracketActive !== false || stopLossOrder.bracketActive !== false
  ) return null;
  return { id: value.id, entryOrder, takeProfitOrder, stopLossOrder };
}

export async function cancelOrder(orderId: string, fetcher: typeof fetch = fetch): Promise<"CANCELLED" | "EXPIRED"> {
  if (!ORDER_ID.test(orderId)) throw new LimitOrderApiError("invalid_order_id", 400);
  const payload = await requestJson(fetcher, `/api/orders/${encodeURIComponent(orderId)}`, { method: "DELETE" });
  if (!isRecord(payload) || (payload.status !== "CANCELLED" && payload.status !== "EXPIRED")) {
    throw new LimitOrderApiError("invalid_response", 200);
  }
  return payload.status;
}

export const LIMIT_ORDER_EXCHANGES = MARKET_DATA_EXCHANGES;
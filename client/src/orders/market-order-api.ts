import type { InstrumentIdentity } from "../market-data/market-data-api";

export type MarketOrderSubmission = Readonly<{
  exchange: InstrumentIdentity["exchange"];
  symbol: string;
  side: "BUY" | "SELL";
  orderType: "MARKET";
  quantity: number;
}>;

export type MarketOrderReceipt =
  | Readonly<{
      status: "completed";
      replayed: false;
      orderId: string;
      tradeId: string;
      exchange: InstrumentIdentity["exchange"];
      symbol: string;
      side: "BUY" | "SELL";
      quantity: number;
      executionPricePaise: number;
      grossValuePaise: number;
      executedAt: string;
    }>
  | Readonly<{
      status: "completed";
      replayed: true;
      orderStatus: string;
      resultReference?: string;
    }>;

export class MarketOrderApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "MarketOrderApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function parseReceipt(value: unknown, input: MarketOrderSubmission): MarketOrderReceipt | null {
  if (!isRecord(value) || value.status !== "completed") return null;
  if (value.replayed === true) {
    if (typeof value.orderStatus !== "string") return null;
    return {
      status: "completed",
      replayed: true,
      orderStatus: value.orderStatus,
      ...(typeof value.resultReference === "string" ? { resultReference: value.resultReference } : {}),
    };
  }

  if (!isRecord(value.order) || !isRecord(value.execution)) return null;
  const { id, exchange, symbol, side, quantity } = value.order;
  const { tradeId, pricePaise, grossValuePaise, executedAt } = value.execution;
  if (
    typeof id !== "string" || id.length === 0 ||
    typeof tradeId !== "string" || tradeId.length === 0 ||
    (exchange !== "NSE" && exchange !== "BSE") ||
    typeof symbol !== "string" ||
    (side !== "BUY" && side !== "SELL") ||
    !isPositiveSafeInteger(quantity) ||
    !isPositiveSafeInteger(pricePaise) ||
    !isPositiveSafeInteger(grossValuePaise) ||
    exchange !== input.exchange || symbol !== input.symbol ||
    side !== input.side || quantity !== input.quantity ||
    BigInt(quantity) * BigInt(pricePaise) !== BigInt(grossValuePaise) ||
    !isTimestamp(executedAt)
  ) return null;
  return {
    status: "completed",
    replayed: false,
    orderId: id,
    tradeId,
    exchange,
    symbol,
    side,
    quantity,
    executionPricePaise: pricePaise,
    grossValuePaise,
    executedAt,
  };
}

export function createMarketOrderIdempotencyKey(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "");
}

export async function submitMarketOrder(
  input: MarketOrderSubmission,
  idempotencyKey: string,
  fetcher: typeof fetch = fetch,
): Promise<MarketOrderReceipt> {
  let response: Response;
  try {
    response = await fetcher(input.side === "BUY" ? "/api/orders/buy" : "/api/orders/sell", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(input),
    });
  } catch {
    throw new MarketOrderApiError("network_error", 0);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new MarketOrderApiError("invalid_response", response.status);
  }
  if (response.status === 202 && isRecord(payload) && payload.status === "in_progress") {
    throw new MarketOrderApiError("request_in_progress", response.status);
  }
  if (!response.ok) {
    const code = isRecord(payload) && typeof payload.error === "string" ? payload.error : "http_error";
    throw new MarketOrderApiError(code, response.status);
  }

  const receipt = parseReceipt(payload, input);
  if (!receipt) throw new MarketOrderApiError("invalid_response", response.status);
  return receipt;
}

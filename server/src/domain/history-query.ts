import {
  EXCHANGES,
  ORDER_SIDES,
  ORDER_STATUSES,
  ORDER_TYPES,
  type Exchange,
  type OrderSide,
  type OrderStatus,
  type OrderType,
} from "./trading.types.js";
import { isStockSymbol, normalizeTradingIdentifier } from "./trading-validation.js";

const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 1_000_000;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_ORDER_FILTERS = new Set(["page", "pageSize", "exchange", "symbol", "side", "orderType", "status", "from", "to"]);
const ALLOWED_TRADE_FILTERS = new Set(["page", "pageSize", "exchange", "symbol", "side", "from", "to"]);

export type HistoryResource = "orders" | "trades";

export type HistoryFilters = Readonly<{
  exchange?: Exchange;
  symbol?: string;
  side?: OrderSide;
  orderType?: OrderType;
  status?: OrderStatus;
  from?: Date;
  to?: Date;
}>;

export type HistoryListQuery = Readonly<{
  page: number;
  pageSize: number;
  offset: number;
  filters: HistoryFilters;
}>;

export type HistoryQueryError =
  | "invalid_query"
  | "unsupported_filter"
  | "invalid_page"
  | "invalid_page_size"
  | "invalid_exchange"
  | "invalid_symbol"
  | "invalid_side"
  | "invalid_order_type"
  | "invalid_order_status"
  | "invalid_date_range"
  | "page_out_of_range";

export type HistoryQueryResult =
  | Readonly<{ success: true; query: HistoryListQuery }>
  | Readonly<{ success: false; error: HistoryQueryError }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  return value.trim();
}

function parsePage(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^[1-9]\d{0,6}$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseDate(value: string, isEnd: boolean): Date | null {
  if (!DATE_ONLY_PATTERN.test(value)) return null;
  const date = new Date(`${value}T${isEnd ? "23:59:59.999" : "00:00:00.000"}Z`);
  if (!Number.isSafeInteger(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

function parseMember<T extends string>(value: string, values: readonly T[]): T | null {
  const normalized = value.toUpperCase();
  return values.find((member) => member === normalized) ?? null;
}

export function parseHistoryQuery(value: unknown, resource: HistoryResource): HistoryQueryResult {
  if (!isRecord(value)) return { success: false, error: "invalid_query" };
  const allowed = resource === "orders" ? ALLOWED_ORDER_FILTERS : ALLOWED_TRADE_FILTERS;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return { success: false, error: "invalid_query" };
    if (!allowed.has(key)) return { success: false, error: "unsupported_filter" };
  }

  const page = parsePage(value.page, 1);
  if (page === null) return { success: false, error: "invalid_page" };
  const pageSize = parsePage(value.pageSize, 20);
  if (pageSize === null || pageSize > MAX_PAGE_SIZE) return { success: false, error: "invalid_page_size" };
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset) || offset > MAX_OFFSET) return { success: false, error: "page_out_of_range" };

  const filters: {
    exchange?: Exchange;
    symbol?: string;
    side?: OrderSide;
    orderType?: OrderType;
    status?: OrderStatus;
    from?: Date;
    to?: Date;
  } = {};

  const exchangeValue = readOptionalString(value.exchange);
  if (exchangeValue === null) return { success: false, error: "invalid_exchange" };
  if (exchangeValue !== undefined) {
    const exchange = parseMember(exchangeValue, EXCHANGES);
    if (!exchange) return { success: false, error: "invalid_exchange" };
    filters.exchange = exchange;
  }

  const symbolValue = readOptionalString(value.symbol);
  if (symbolValue === null) return { success: false, error: "invalid_symbol" };
  if (symbolValue !== undefined) {
    const symbol = normalizeTradingIdentifier(symbolValue);
    if (!isStockSymbol(symbol)) return { success: false, error: "invalid_symbol" };
    filters.symbol = symbol;
  }

  const sideValue = readOptionalString(value.side);
  if (sideValue === null) return { success: false, error: "invalid_side" };
  if (sideValue !== undefined) {
    const side = parseMember(sideValue, ORDER_SIDES);
    if (!side) return { success: false, error: "invalid_side" };
    filters.side = side;
  }

  if (resource === "orders") {
    const orderTypeValue = readOptionalString(value.orderType);
    if (orderTypeValue === null) return { success: false, error: "invalid_order_type" };
    if (orderTypeValue !== undefined) {
      const orderType = parseMember(orderTypeValue, ORDER_TYPES);
      if (!orderType) return { success: false, error: "invalid_order_type" };
      filters.orderType = orderType;
    }
    const statusValue = readOptionalString(value.status);
    if (statusValue === null) return { success: false, error: "invalid_order_status" };
    if (statusValue !== undefined) {
      const status = parseMember(statusValue, ORDER_STATUSES);
      if (!status) return { success: false, error: "invalid_order_status" };
      filters.status = status;
    }
  }

  const fromValue = readOptionalString(value.from);
  const toValue = readOptionalString(value.to);
  if (fromValue === null || toValue === null) return { success: false, error: "invalid_date_range" };
  if (fromValue !== undefined) {
    const from = parseDate(fromValue, false);
    if (!from) return { success: false, error: "invalid_date_range" };
    filters.from = from;
  }
  if (toValue !== undefined) {
    const to = parseDate(toValue, true);
    if (!to) return { success: false, error: "invalid_date_range" };
    filters.to = to;
  }
  if (filters.from && filters.to && filters.from.getTime() > filters.to.getTime()) {
    return { success: false, error: "invalid_date_range" };
  }

  return { success: true, query: Object.freeze({ page, pageSize, offset, filters: Object.freeze(filters) }) };
}
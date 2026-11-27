export function normalizeTradingIdentifier(value: unknown): unknown {
  return typeof value === "string" ? value.trim().toUpperCase() : value;
}

const STOCK_SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.&-]{0,29}$/;

export function isStockSymbol(value: unknown): value is string {
  return typeof value === "string" && STOCK_SYMBOL_PATTERN.test(value);
}

export function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

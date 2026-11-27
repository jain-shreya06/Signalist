import { isPositiveSafeInteger } from "./trading-validation.js";

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type GrossExecutionValueResult =
  | { success: true; grossValuePaise: number }
  | { success: false; error: "invalid_quantity" | "invalid_execution_price" | "gross_value_overflow" };

/** Calculates whole-share gross value with exact intermediate arithmetic. */
export function calculateGrossExecutionValuePaise(
  quantity: unknown,
  executionPricePaise: unknown,
): GrossExecutionValueResult {
  if (!isPositiveSafeInteger(quantity)) {
    return { success: false, error: "invalid_quantity" };
  }
  if (!isPositiveSafeInteger(executionPricePaise)) {
    return { success: false, error: "invalid_execution_price" };
  }

  const grossValuePaise = BigInt(quantity) * BigInt(executionPricePaise);
  if (grossValuePaise > MAX_SAFE_INTEGER_BIGINT) {
    return { success: false, error: "gross_value_overflow" };
  }

  return { success: true, grossValuePaise: Number(grossValuePaise) };
}
import assert from "node:assert/strict";
import test from "node:test";
import { calculateGrossExecutionValuePaise } from "../server/src/domain/trade-execution.ts";

test("gross execution value uses exact integer paise arithmetic", () => {
  assert.deepEqual(calculateGrossExecutionValuePaise(125, 25_001), {
    success: true,
    grossValuePaise: 3_125_125,
  });
});

test("gross execution value accepts the safe-integer boundary", () => {
  assert.deepEqual(calculateGrossExecutionValuePaise(1, Number.MAX_SAFE_INTEGER), {
    success: true,
    grossValuePaise: Number.MAX_SAFE_INTEGER,
  });
});

test("gross execution value rejects invalid quantity and price", () => {
  assert.deepEqual(calculateGrossExecutionValuePaise(0, 100), {
    success: false,
    error: "invalid_quantity",
  });
  assert.deepEqual(calculateGrossExecutionValuePaise(1.5, 100), {
    success: false,
    error: "invalid_quantity",
  });
  assert.deepEqual(calculateGrossExecutionValuePaise(1, 0), {
    success: false,
    error: "invalid_execution_price",
  });
});

test("gross execution value rejects overflow using BigInt intermediates", () => {
  assert.deepEqual(calculateGrossExecutionValuePaise(2, Number.MAX_SAFE_INTEGER), {
    success: false,
    error: "gross_value_overflow",
  });
});
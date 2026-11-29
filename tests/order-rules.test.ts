import assert from "node:assert/strict";
import test from "node:test";
import {
  validateOrderTransition,
  type OrderTransitionInput,
} from "../server/src/domain/order-rules.ts";
import type { OrderStatus } from "../server/src/domain/trading.types.js";

const VALID_TRANSITION: OrderTransitionInput = {
  currentStatus: "PENDING",
  nextStatus: "PARTIALLY_FILLED",
  orderedQuantity: 5,
  currentFilledQuantity: 0,
  nextFilledQuantity: 2,
};

function transitionResult(overrides: Partial<OrderTransitionInput> = {}) {
  return validateOrderTransition({ ...VALID_TRANSITION, ...overrides });
}

test("allows every transition in the order status policy", () => {
  const allowedTransitions: OrderTransitionInput[] = [
    { ...VALID_TRANSITION, nextStatus: "PARTIALLY_FILLED", nextFilledQuantity: 2 },
    { ...VALID_TRANSITION, nextStatus: "FILLED", nextFilledQuantity: 5 },
    { ...VALID_TRANSITION, nextStatus: "CANCELLED", nextFilledQuantity: 0 },
    { ...VALID_TRANSITION, nextStatus: "REJECTED", nextFilledQuantity: 0 },
    { ...VALID_TRANSITION, nextStatus: "EXPIRED", nextFilledQuantity: 0 },
    { ...VALID_TRANSITION, nextStatus: "RECONCILIATION_REQUIRED", nextFilledQuantity: 0 },
    {
      ...VALID_TRANSITION,
      currentStatus: "PARTIALLY_FILLED",
      currentFilledQuantity: 2,
      nextStatus: "PARTIALLY_FILLED",
      nextFilledQuantity: 3,
    },
    {
      ...VALID_TRANSITION,
      currentStatus: "PARTIALLY_FILLED",
      currentFilledQuantity: 2,
      nextStatus: "FILLED",
      nextFilledQuantity: 5,
    },
    {
      ...VALID_TRANSITION,
      currentStatus: "PARTIALLY_FILLED",
      currentFilledQuantity: 2,
      nextStatus: "CANCELLED",
      nextFilledQuantity: 2,
    },
  ];

  for (const input of allowedTransitions) {
    assert.deepEqual(validateOrderTransition(input), { success: true }, JSON.stringify(input));
  }
});

test("rejects every disallowed transition from nonterminal states", () => {
  const forbiddenTransitions: OrderTransitionInput[] = [
    { ...VALID_TRANSITION, nextStatus: "PENDING", nextFilledQuantity: 0 },
    {
      ...VALID_TRANSITION,
      currentStatus: "PARTIALLY_FILLED",
      currentFilledQuantity: 2,
      nextStatus: "PENDING",
      nextFilledQuantity: 0,
    },
    {
      ...VALID_TRANSITION,
      currentStatus: "PARTIALLY_FILLED",
      currentFilledQuantity: 2,
      nextStatus: "REJECTED",
      nextFilledQuantity: 0,
    },
    {
      ...VALID_TRANSITION,
      currentStatus: "PARTIALLY_FILLED",
      currentFilledQuantity: 2,
      nextStatus: "EXPIRED",
      nextFilledQuantity: 0,
    },
  ];

  for (const input of forbiddenTransitions) {
    assert.equal(validateOrderTransition(input).success, false, JSON.stringify(input));
  }
});

test("terminal statuses and reconciliation holds cannot transition automatically", () => {
  const terminalStatuses: OrderStatus[] = ["FILLED", "CANCELLED", "REJECTED", "EXPIRED", "RECONCILIATION_REQUIRED"];
  const statuses: OrderStatus[] = [
    "PENDING",
    "PARTIALLY_FILLED",
    ...terminalStatuses,
  ];

  for (const currentStatus of terminalStatuses) {
    const filledQuantity = currentStatus === "FILLED" ? 5 : 0;
    for (const nextStatus of statuses) {
      const nextFilledQuantity =
        nextStatus === "PARTIALLY_FILLED" ? 1 :
        nextStatus === "FILLED" ? 5 :
        0;
      assert.equal(
        transitionResult({
          currentStatus,
          currentFilledQuantity: filledQuantity,
          nextStatus,
          nextFilledQuantity,
        }).success,
        false,
        `${currentStatus} -> ${nextStatus} must be rejected`,
      );
    }
  }
});

test("partial cancellation preserves the current cumulative filled quantity", () => {
  const result = transitionResult({
    currentStatus: "PARTIALLY_FILLED",
    currentFilledQuantity: 2,
    nextStatus: "CANCELLED",
    nextFilledQuantity: 3,
  });

  assert.deepEqual(result, {
    success: false,
    error: "partial_cancel_must_preserve_filled_quantity",
  });
});

test("partial-to-partial transitions require increased cumulative fills", () => {
  const result = transitionResult({
    currentStatus: "PARTIALLY_FILLED",
    currentFilledQuantity: 2,
    nextStatus: "PARTIALLY_FILLED",
    nextFilledQuantity: 2,
  });

  assert.deepEqual(result, {
    success: false,
    error: "partial_fill_must_increase",
  });
});

test("filled quantity cannot decrease", () => {
  const result = transitionResult({
    currentStatus: "PARTIALLY_FILLED",
    currentFilledQuantity: 2,
    nextStatus: "CANCELLED",
    nextFilledQuantity: 1,
  });

  assert.deepEqual(result, { success: false, error: "fill_quantity_decreased" });
});

test("rejects invalid ordered and cumulative filled quantities", () => {
  for (const orderedQuantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      transitionResult({ orderedQuantity }).success,
      false,
      `orderedQuantity ${String(orderedQuantity)} should be rejected`,
    );
  }

  const invalidFilledQuantities = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    6,
  ];
  for (const currentFilledQuantity of invalidFilledQuantities) {
    assert.equal(
      transitionResult({ currentFilledQuantity }).success,
      false,
      `currentFilledQuantity ${String(currentFilledQuantity)} should be rejected`,
    );
  }
  for (const nextFilledQuantity of invalidFilledQuantities) {
    assert.equal(
      transitionResult({ nextFilledQuantity }).success,
      false,
      `nextFilledQuantity ${String(nextFilledQuantity)} should be rejected`,
    );
  }
});

test("rejects inconsistent current and proposed status/fill combinations", () => {
  const invalidCombinations: OrderTransitionInput[] = [
    { ...VALID_TRANSITION, currentStatus: "PENDING", currentFilledQuantity: 1 },
    { ...VALID_TRANSITION, currentStatus: "PARTIALLY_FILLED", currentFilledQuantity: 0 },
    { ...VALID_TRANSITION, currentStatus: "FILLED", currentFilledQuantity: 4 },
    { ...VALID_TRANSITION, currentStatus: "CANCELLED", currentFilledQuantity: 5 },
    { ...VALID_TRANSITION, currentStatus: "REJECTED", currentFilledQuantity: 1 },
    { ...VALID_TRANSITION, currentStatus: "EXPIRED", currentFilledQuantity: 1 },
    { ...VALID_TRANSITION, nextStatus: "PARTIALLY_FILLED", nextFilledQuantity: 0 },
    { ...VALID_TRANSITION, nextStatus: "FILLED", nextFilledQuantity: 4 },
    { ...VALID_TRANSITION, nextStatus: "CANCELLED", nextFilledQuantity: 5 },
    { ...VALID_TRANSITION, nextStatus: "REJECTED", nextFilledQuantity: 1 },
    { ...VALID_TRANSITION, nextStatus: "EXPIRED", nextFilledQuantity: 1 },
  ];

  for (const input of invalidCombinations) {
    assert.equal(validateOrderTransition(input).success, false, JSON.stringify(input));
  }
});

test("rejects invalid status values at runtime", () => {
  const result = validateOrderTransition({
    ...VALID_TRANSITION,
    currentStatus: "UNKNOWN" as OrderStatus,
  });

  assert.deepEqual(result, { success: false, error: "invalid_status" });

  const invalidNextStatus = validateOrderTransition({
    ...VALID_TRANSITION,
    nextStatus: "UNKNOWN" as OrderStatus,
  });

  assert.deepEqual(invalidNextStatus, { success: false, error: "invalid_status" });
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  validateSellAvailability,
  type SellAvailabilityInput,
} from "../server/src/domain/position-rules.ts";

const VALID_INPUT: SellAvailabilityInput = {
  userId: "auth-user-1",
  exchange: "NSE",
  symbol: "RELIANCE",
  sellQuantity: 40,
  position: {
    userId: "auth-user-1",
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 100,
  },
};

function sellResult(overrides: Partial<SellAvailabilityInput> = {}) {
  return validateSellAvailability({ ...VALID_INPUT, ...overrides });
}

test("valid partial sale returns the remaining positive holding", () => {
  assert.deepEqual(sellResult(), {
    success: true,
    remainingQuantity: 60,
    positionMustBeDeleted: false,
  });
});

test("valid full exit marks the Position for future deletion without mutating it", () => {
  const position = Object.freeze({ ...VALID_INPUT.position! });
  const before = { ...position };

  assert.deepEqual(
    sellResult({ sellQuantity: 100, position }),
    {
      success: true,
      remainingQuantity: 0,
      positionMustBeDeleted: true,
    },
  );
  assert.deepEqual(position, before);
});

test("rejects selling more shares than the matching Position holds", () => {
  assert.deepEqual(
    sellResult({ sellQuantity: 120 }),
    { success: false, error: "insufficient_position_quantity" },
  );
});

test("rejects missing Position records", () => {
  assert.deepEqual(
    sellResult({ position: null }),
    { success: false, error: "position_not_found" },
  );
  assert.deepEqual(
    sellResult({ position: undefined }),
    { success: false, error: "position_not_found" },
  );
});

test("rejects owner, exchange, and symbol mismatches", () => {
  const cases: Array<{
    position: Partial<NonNullable<SellAvailabilityInput["position"]>>;
    error: string;
  }> = [
    { position: { userId: "auth-user-2" }, error: "position_user_mismatch" },
    { position: { exchange: "BSE" }, error: "position_exchange_mismatch" },
    { position: { symbol: "TCS" }, error: "position_symbol_mismatch" },
  ];

  for (const { position, error } of cases) {
    assert.deepEqual(
      sellResult({ position: { ...VALID_INPUT.position, ...position } }),
      { success: false, error },
    );
  }
});

test("normalizes exchange and symbol identifiers consistently", () => {
  assert.deepEqual(
    sellResult({
      exchange: " nse ",
      symbol: " reliance ",
      position: {
        userId: "auth-user-1",
        exchange: "NSE",
        symbol: "ReLiAnCe",
        quantity: 100,
      },
    }),
    {
      success: true,
      remainingQuantity: 60,
      positionMustBeDeleted: false,
    },
  );
});

test("rejects invalid user identifiers, exchanges, and symbols", () => {
  const invalidCases: Array<{
    overrides: Partial<SellAvailabilityInput>;
    error: string;
  }> = [
    { overrides: { userId: undefined }, error: "invalid_user_id" },
    { overrides: { userId: "" }, error: "invalid_user_id" },
    { overrides: { userId: " \t " }, error: "invalid_user_id" },
    { overrides: { exchange: "NYSE" }, error: "invalid_exchange" },
    { overrides: { exchange: undefined }, error: "invalid_exchange" },
    { overrides: { symbol: "RELIANCE/USER" }, error: "invalid_symbol" },
    { overrides: { symbol: undefined }, error: "invalid_symbol" },
  ];

  for (const { overrides, error } of invalidCases) {
    assert.deepEqual(sellResult(overrides), { success: false, error });
  }
});

test("rejects invalid Position identity and quantity values", () => {
  const invalidPositions: Array<{
    position: Partial<NonNullable<SellAvailabilityInput["position"]>>;
    error: string;
  }> = [
    { position: { userId: undefined }, error: "invalid_position_user_id" },
    { position: { exchange: "NYSE" }, error: "invalid_position_exchange" },
    { position: { symbol: "RELIANCE/USER" }, error: "invalid_position_symbol" },
    { position: { quantity: 0 }, error: "invalid_position_quantity" },
    { position: { quantity: -1 }, error: "invalid_position_quantity" },
    { position: { quantity: 1.5 }, error: "invalid_position_quantity" },
    { position: { quantity: Number.MAX_SAFE_INTEGER + 1 }, error: "invalid_position_quantity" },
  ];

  for (const { position, error } of invalidPositions) {
    assert.deepEqual(
      sellResult({ position: { ...VALID_INPUT.position, ...position } }),
      { success: false, error },
    );
  }
});

test("rejects malformed Position quantities", () => {
  for (const quantity of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "100",
    null,
    undefined,
  ]) {
    assert.deepEqual(
      sellResult({
        position: { ...VALID_INPUT.position, quantity },
      }),
      { success: false, error: "invalid_position_quantity" },
      `Position quantity ${String(quantity)} should be rejected`,
    );
  }
});

test("rejects zero, negative, fractional, unsafe, and nonnumeric sell quantities", () => {
  for (const sellQuantity of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "40",
  ]) {
    assert.deepEqual(
      sellResult({ sellQuantity }),
      { success: false, error: "invalid_sell_quantity" },
      `sellQuantity ${String(sellQuantity)} should be rejected`,
    );
  }
});

test("sell validation does not mutate its input", () => {
  const position = Object.freeze({ ...VALID_INPUT.position! });
  const input = Object.freeze({ ...VALID_INPUT, position });
  const before = { ...input, position: { ...position } };

  assert.deepEqual(validateSellAvailability(input), {
    success: true,
    remainingQuantity: 60,
    positionMustBeDeleted: false,
  });
  assert.deepEqual(input, before);
});

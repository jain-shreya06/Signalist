import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateBuyCostBasis,
  calculateSellCostBasis,
  deriveAverageCostPerShare,
  type BuyCostBasisInput,
  type SellCostBasisInput,
} from "../server/src/domain/cost-basis-rules.ts";

test("first purchase creates exact quantity and total cost basis", () => {
  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: null,
      boughtQuantity: 10,
      executionPricePaise: 25_000,
    }),
    {
      success: true,
      newQuantity: 10,
      addedCostPaise: 250_000,
      newCostBasisPaise: 250_000,
    },
  );
});

test("buy fills at different prices accumulate total acquisition cost", () => {
  const firstBuy = calculateBuyCostBasis({
    existingPosition: null,
    boughtQuantity: 10,
    executionPricePaise: 25_000,
  });
  assert.equal(firstBuy.success, true);
  if (!firstBuy.success) return;

  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: {
        quantity: firstBuy.newQuantity,
        costBasisPaise: firstBuy.newCostBasisPaise,
      },
      boughtQuantity: 5,
      executionPricePaise: 30_000,
    }),
    {
      success: true,
      newQuantity: 15,
      addedCostPaise: 150_000,
      newCostBasisPaise: 400_000,
    },
  );
});

test("buy calculations accept the safe-integer boundary", () => {
  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: null,
      boughtQuantity: 1,
      executionPricePaise: Number.MAX_SAFE_INTEGER,
    }),
    {
      success: true,
      newQuantity: 1,
      addedCostPaise: Number.MAX_SAFE_INTEGER,
      newCostBasisPaise: Number.MAX_SAFE_INTEGER,
    },
  );
});

test("buy calculations reject invalid existing positions", () => {
  const invalidExistingPositions: BuyCostBasisInput[] = [
    { existingPosition: undefined, boughtQuantity: 1, executionPricePaise: 1 },
    ...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1", null, undefined]
      .map((quantity) => ({
        existingPosition: { quantity, costBasisPaise: 0 },
        boughtQuantity: 1,
        executionPricePaise: 1,
      })),
    ...[-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "0", null, undefined]
      .map((costBasisPaise) => ({
        existingPosition: { quantity: 1, costBasisPaise },
        boughtQuantity: 1,
        executionPricePaise: 1,
      })),
  ];

  for (const input of invalidExistingPositions) {
    assert.equal(calculateBuyCostBasis(input).success, false, JSON.stringify(input));
  }
});

test("buy calculations reject invalid bought quantities and execution prices", () => {
  const validBuy = {
    existingPosition: null,
    boughtQuantity: 1,
    executionPricePaise: 1,
  };
  const invalidQuantities = [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "1",
    null,
    undefined,
  ];
  for (const boughtQuantity of invalidQuantities) {
    assert.deepEqual(
      calculateBuyCostBasis({ ...validBuy, boughtQuantity }),
      { success: false, error: "invalid_bought_quantity" },
    );
  }

  const invalidPrices = [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "1",
    null,
    undefined,
  ];
  for (const executionPricePaise of invalidPrices) {
    assert.deepEqual(
      calculateBuyCostBasis({ ...validBuy, executionPricePaise }),
      { success: false, error: "invalid_execution_price" },
    );
  }
});

test("buy calculations reject quantity, multiplication, and addition overflow", () => {
  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: { quantity: Number.MAX_SAFE_INTEGER, costBasisPaise: 0 },
      boughtQuantity: 1,
      executionPricePaise: 1,
    }),
    { success: false, error: "new_quantity_overflow" },
  );
  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: null,
      boughtQuantity: 2,
      executionPricePaise: Number.MAX_SAFE_INTEGER,
    }),
    { success: false, error: "added_cost_overflow" },
  );
  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: { quantity: 1, costBasisPaise: Number.MAX_SAFE_INTEGER },
      boughtQuantity: 1,
      executionPricePaise: 1,
    }),
    { success: false, error: "new_cost_basis_overflow" },
  );
});

test("buy calculations do not mutate their inputs", () => {
  const existingPosition = Object.freeze({ quantity: 10, costBasisPaise: 250_000 });
  const input = Object.freeze({
    existingPosition,
    boughtQuantity: 2,
    executionPricePaise: 30_000,
  });

  assert.deepEqual(calculateBuyCostBasis(input), {
    success: true,
    newQuantity: 12,
    addedCostPaise: 60_000,
    newCostBasisPaise: 310_000,
  });
  assert.deepEqual(existingPosition, { quantity: 10, costBasisPaise: 250_000 });
  assert.deepEqual(input, {
    existingPosition,
    boughtQuantity: 2,
    executionPricePaise: 30_000,
  });
});

test("buy calculations accept a zero existing cost basis", () => {
  assert.deepEqual(
    calculateBuyCostBasis({
      existingPosition: { quantity: 3, costBasisPaise: 0 },
      boughtQuantity: 1,
      executionPricePaise: 12_500,
    }),
    {
      success: true,
      newQuantity: 4,
      addedCostPaise: 12_500,
      newCostBasisPaise: 12_500,
    },
  );
});

test("partial sale removes a floored proportional cost basis", () => {
  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 100,
      currentCostBasisPaise: 100_000,
      soldQuantity: 40,
    }),
    {
      success: true,
      removedCostBasisPaise: 40_000,
      remainingQuantity: 60,
      remainingCostBasisPaise: 60_000,
      positionMustBeDeleted: false,
    },
  );

  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 10,
      currentCostBasisPaise: 2_500,
      soldQuantity: 4,
    }),
    {
      success: true,
      removedCostBasisPaise: 1_000,
      remainingQuantity: 6,
      remainingCostBasisPaise: 1_500,
      positionMustBeDeleted: false,
    },
  );

  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 3,
      currentCostBasisPaise: 100,
      soldQuantity: 1,
    }),
    {
      success: true,
      removedCostBasisPaise: 33,
      remainingQuantity: 2,
      remainingCostBasisPaise: 67,
      positionMustBeDeleted: false,
    },
  );
});

test("partial sale handles small cost basis, one share, and all but one share", () => {
  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 100,
      currentCostBasisPaise: 1,
      soldQuantity: 1,
    }),
    {
      success: true,
      removedCostBasisPaise: 0,
      remainingQuantity: 99,
      remainingCostBasisPaise: 1,
      positionMustBeDeleted: false,
    },
  );

  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 3,
      currentCostBasisPaise: 100,
      soldQuantity: 2,
    }),
    {
      success: true,
      removedCostBasisPaise: 66,
      remainingQuantity: 1,
      remainingCostBasisPaise: 34,
      positionMustBeDeleted: false,
    },
  );
});

test("partial sale keeps an unsafe intermediate product exact with BigInt", () => {
  assert.ok(
    BigInt(Number.MAX_SAFE_INTEGER) * 2n > BigInt(Number.MAX_SAFE_INTEGER),
  );
  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 3,
      currentCostBasisPaise: Number.MAX_SAFE_INTEGER,
      soldQuantity: 2,
    }),
    {
      success: true,
      removedCostBasisPaise: 6_004_799_503_160_660,
      remainingQuantity: 1,
      remainingCostBasisPaise: 3_002_399_751_580_331,
      positionMustBeDeleted: false,
    },
  );
});

test("full exit removes all remaining basis without residual paise", () => {
  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 3,
      currentCostBasisPaise: 101,
      soldQuantity: 3,
    }),
    {
      success: true,
      removedCostBasisPaise: 101,
      remainingQuantity: 0,
      remainingCostBasisPaise: 0,
      positionMustBeDeleted: true,
    },
  );
});

test("sale calculations reject invalid quantities and cost basis", () => {
  const validSale: SellCostBasisInput = {
    currentQuantity: 5,
    currentCostBasisPaise: 10_000,
    soldQuantity: 1,
  };
  const invalidQuantities = [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "1",
    null,
    undefined,
  ];

  for (const currentQuantity of invalidQuantities) {
    assert.deepEqual(
      calculateSellCostBasis({ ...validSale, currentQuantity }),
      { success: false, error: "invalid_current_quantity" },
    );
  }
  for (const soldQuantity of invalidQuantities) {
    assert.deepEqual(
      calculateSellCostBasis({ ...validSale, soldQuantity }),
      { success: false, error: "invalid_sold_quantity" },
    );
  }

  const invalidCostBasis = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "10",
    null,
    undefined,
  ];
  for (const currentCostBasisPaise of invalidCostBasis) {
    assert.deepEqual(
      calculateSellCostBasis({ ...validSale, currentCostBasisPaise }),
      { success: false, error: "invalid_current_cost_basis" },
    );
  }

  assert.deepEqual(
    calculateSellCostBasis({ ...validSale, soldQuantity: 6 }),
    { success: false, error: "sold_quantity_exceeds_position" },
  );
});

test("sale calculations accept zero basis and safe-integer boundaries", () => {
  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 2,
      currentCostBasisPaise: 0,
      soldQuantity: 1,
    }),
    {
      success: true,
      removedCostBasisPaise: 0,
      remainingQuantity: 1,
      remainingCostBasisPaise: 0,
      positionMustBeDeleted: false,
    },
  );
  assert.deepEqual(
    calculateSellCostBasis({
      currentQuantity: 1,
      currentCostBasisPaise: Number.MAX_SAFE_INTEGER,
      soldQuantity: 1,
    }),
    {
      success: true,
      removedCostBasisPaise: Number.MAX_SAFE_INTEGER,
      remainingQuantity: 0,
      remainingCostBasisPaise: 0,
      positionMustBeDeleted: true,
    },
  );
});

test("sale calculations do not mutate their inputs", () => {
  const input = Object.freeze({
    currentQuantity: 3,
    currentCostBasisPaise: 100,
    soldQuantity: 1,
  });
  const before = { ...input };

  assert.deepEqual(calculateSellCostBasis(input), {
    success: true,
    removedCostBasisPaise: 33,
    remainingQuantity: 2,
    remainingCostBasisPaise: 67,
    positionMustBeDeleted: false,
  });
  assert.deepEqual(input, before);
});

test("average cost returns an exact rational paise-per-share value", () => {
  assert.deepEqual(
    deriveAverageCostPerShare({ quantity: 4, costBasisPaise: 100_000 }),
    {
      success: true,
      averageCostPerShare: { numeratorPaise: 100_000, denominatorShares: 4 },
    },
  );
  assert.deepEqual(
    deriveAverageCostPerShare({ quantity: 2, costBasisPaise: 25_001 }),
    {
      success: true,
      averageCostPerShare: { numeratorPaise: 25_001, denominatorShares: 2 },
    },
  );
  assert.deepEqual(
    deriveAverageCostPerShare({ quantity: 2, costBasisPaise: 0 }),
    {
      success: true,
      averageCostPerShare: { numeratorPaise: 0, denominatorShares: 2 },
    },
  );
});

test("average cost rejects invalid quantity and cost basis", () => {
  for (const quantity of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "2",
    null,
    undefined,
  ]) {
    assert.deepEqual(
      deriveAverageCostPerShare({ quantity, costBasisPaise: 100 }),
      { success: false, error: "invalid_quantity" },
    );
  }

  for (const costBasisPaise of [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "100",
    null,
    undefined,
  ]) {
    assert.deepEqual(
      deriveAverageCostPerShare({ quantity: 2, costBasisPaise }),
      { success: false, error: "invalid_cost_basis" },
    );
  }
});

test("average cost does not mutate its input", () => {
  const input = Object.freeze({ quantity: 3, costBasisPaise: 10_000 });
  const before = { ...input };

  assert.deepEqual(deriveAverageCostPerShare(input), {
    success: true,
    averageCostPerShare: { numeratorPaise: 10_000, denominatorShares: 3 },
  });
  assert.deepEqual(input, before);
});

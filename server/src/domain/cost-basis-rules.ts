import {
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
} from "./trading-validation.js";

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type CostBasisPositionInput = Readonly<{
  quantity?: unknown;
  costBasisPaise?: unknown;
}>;

export type BuyCostBasisInput = Readonly<{
  existingPosition?: CostBasisPositionInput | null;
  boughtQuantity?: unknown;
  executionPricePaise?: unknown;
}>;

export type BuyCostBasisError =
  | "invalid_existing_position"
  | "invalid_existing_quantity"
  | "invalid_existing_cost_basis"
  | "invalid_bought_quantity"
  | "invalid_execution_price"
  | "new_quantity_overflow"
  | "added_cost_overflow"
  | "new_cost_basis_overflow";

export type BuyCostBasisResult =
  | {
      success: true;
      newQuantity: number;
      addedCostPaise: number;
      newCostBasisPaise: number;
    }
  | { success: false; error: BuyCostBasisError };

export type SellCostBasisInput = Readonly<{
  currentQuantity?: unknown;
  currentCostBasisPaise?: unknown;
  soldQuantity?: unknown;
}>;

export type SellCostBasisError =
  | "invalid_current_quantity"
  | "invalid_current_cost_basis"
  | "invalid_sold_quantity"
  | "sold_quantity_exceeds_position"
  | "calculation_result_out_of_range";

export type SellCostBasisResult =
  | {
      success: true;
      removedCostBasisPaise: number;
      remainingQuantity: number;
      remainingCostBasisPaise: number;
      positionMustBeDeleted: boolean;
    }
  | { success: false; error: SellCostBasisError };

export type AverageCostInput = Readonly<{
  quantity?: unknown;
  costBasisPaise?: unknown;
}>;

export type AverageCostError =
  | "invalid_quantity"
  | "invalid_cost_basis";

/** The exact average is numeratorPaise divided by denominatorShares. */
export type AverageCostResult =
  | {
      success: true;
      averageCostPerShare: {
        numeratorPaise: number;
        denominatorShares: number;
      };
    }
  | { success: false; error: AverageCostError };

function toSafeNonNegativeNumber(value: bigint): number | undefined {
  if (value < 0n || value > MAX_SAFE_INTEGER_BIGINT) return undefined;

  const result = Number(value);
  return Number.isSafeInteger(result) ? result : undefined;
}

export function calculateBuyCostBasis(
  input: BuyCostBasisInput,
): BuyCostBasisResult {
  if (input.existingPosition === undefined) {
    return { success: false, error: "invalid_existing_position" };
  }

  let existingQuantity = 0;
  let existingCostBasisPaise = 0;
  if (input.existingPosition !== null) {
    if (typeof input.existingPosition !== "object") {
      return { success: false, error: "invalid_existing_position" };
    }
    if (!isPositiveSafeInteger(input.existingPosition.quantity)) {
      return { success: false, error: "invalid_existing_quantity" };
    }
    if (!isNonNegativeSafeInteger(input.existingPosition.costBasisPaise)) {
      return { success: false, error: "invalid_existing_cost_basis" };
    }
    existingQuantity = input.existingPosition.quantity;
    existingCostBasisPaise = input.existingPosition.costBasisPaise;
  }

  if (!isPositiveSafeInteger(input.boughtQuantity)) {
    return { success: false, error: "invalid_bought_quantity" };
  }
  if (!isPositiveSafeInteger(input.executionPricePaise)) {
    return { success: false, error: "invalid_execution_price" };
  }

  const existingQuantityBigInt = BigInt(existingQuantity);
  const boughtQuantityBigInt = BigInt(input.boughtQuantity);
  const addedCostBigInt =
    boughtQuantityBigInt * BigInt(input.executionPricePaise);
  const newQuantityBigInt = existingQuantityBigInt + boughtQuantityBigInt;
  const newCostBasisBigInt =
    BigInt(existingCostBasisPaise) + addedCostBigInt;

  const newQuantity = toSafeNonNegativeNumber(newQuantityBigInt);
  if (newQuantity === undefined) {
    return { success: false, error: "new_quantity_overflow" };
  }

  const addedCostPaise = toSafeNonNegativeNumber(addedCostBigInt);
  if (addedCostPaise === undefined) {
    return { success: false, error: "added_cost_overflow" };
  }

  const newCostBasisPaise = toSafeNonNegativeNumber(newCostBasisBigInt);
  if (newCostBasisPaise === undefined) {
    return { success: false, error: "new_cost_basis_overflow" };
  }

  return {
    success: true,
    newQuantity,
    addedCostPaise,
    newCostBasisPaise,
  };
}

export function calculateSellCostBasis(
  input: SellCostBasisInput,
): SellCostBasisResult {
  const { currentQuantity, currentCostBasisPaise, soldQuantity } = input;

  if (!isPositiveSafeInteger(currentQuantity)) {
    return { success: false, error: "invalid_current_quantity" };
  }
  if (!isNonNegativeSafeInteger(currentCostBasisPaise)) {
    return { success: false, error: "invalid_current_cost_basis" };
  }
  if (!isPositiveSafeInteger(soldQuantity)) {
    return { success: false, error: "invalid_sold_quantity" };
  }
  if (soldQuantity > currentQuantity) {
    return { success: false, error: "sold_quantity_exceeds_position" };
  }

  const currentQuantityBigInt = BigInt(currentQuantity);
  const soldQuantityBigInt = BigInt(soldQuantity);
  const currentCostBasisBigInt = BigInt(currentCostBasisPaise);

  let removedCostBasisBigInt: bigint;
  let remainingQuantityBigInt: bigint;
  let remainingCostBasisBigInt: bigint;

  if (soldQuantity === currentQuantity) {
    removedCostBasisBigInt = currentCostBasisBigInt;
    remainingQuantityBigInt = 0n;
    remainingCostBasisBigInt = 0n;
  } else {
    removedCostBasisBigInt =
      (currentCostBasisBigInt * soldQuantityBigInt) / currentQuantityBigInt;
    remainingQuantityBigInt = currentQuantityBigInt - soldQuantityBigInt;
    remainingCostBasisBigInt =
      currentCostBasisBigInt - removedCostBasisBigInt;
  }

  const removedCostBasisPaise =
    toSafeNonNegativeNumber(removedCostBasisBigInt);
  const remainingQuantity =
    toSafeNonNegativeNumber(remainingQuantityBigInt);
  const remainingCostBasisPaise =
    toSafeNonNegativeNumber(remainingCostBasisBigInt);

  if (
    removedCostBasisPaise === undefined ||
    remainingQuantity === undefined ||
    remainingCostBasisPaise === undefined
  ) {
    return { success: false, error: "calculation_result_out_of_range" };
  }

  return {
    success: true,
    removedCostBasisPaise,
    remainingQuantity,
    remainingCostBasisPaise,
    positionMustBeDeleted: remainingQuantity === 0,
  };
}

export function deriveAverageCostPerShare(
  input: AverageCostInput,
): AverageCostResult {
  if (!isPositiveSafeInteger(input.quantity)) {
    return { success: false, error: "invalid_quantity" };
  }
  if (!isNonNegativeSafeInteger(input.costBasisPaise)) {
    return { success: false, error: "invalid_cost_basis" };
  }

  return {
    success: true,
    averageCostPerShare: {
      numeratorPaise: input.costBasisPaise,
      denominatorShares: input.quantity,
    },
  };
}

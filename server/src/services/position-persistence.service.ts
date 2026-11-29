import type { ClientSession } from "mongoose";
import { calculateBuyCostBasis, calculateSellCostBasis } from "../domain/cost-basis-rules.js";
import { EXCHANGES, type Exchange } from "../domain/trading.types.js";
import {
  isNonBlankString,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "../domain/trading-validation.js";
import { validateSellAvailability } from "../domain/position-rules.js";
import {
  ensurePositionIndexes,
  Position,
  type PositionDocument,
} from "../models/position.model.js";
import { isActiveTransactionSession } from "./persistence-session.js";

export type PositionIdentity = Readonly<{
  userId: string;
  exchange: Exchange;
  symbol: string;
}>;

type PositionState = Readonly<{ quantity: number; costBasisPaise: number }>;
type PositionUpdateExpectation = PositionState & Readonly<{ reservedQuantity?: number; minimumQuantity?: number }>;
type PositionWriteState = PositionState & Readonly<{ reservedQuantity?: number }>;

export type PositionMutationResult =
  | { kind: "created"; position: PositionState }
  | { kind: "updated"; position: PositionState }
  | { kind: "deleted" }
  | { kind: "invalid_identity" }
  | { kind: "invalid_quantity_or_price" }
  | { kind: "invalid_position_state" }
  | { kind: "position_not_found" }
  | { kind: "insufficient_quantity" }
  | { kind: "concurrent_update" };

export class PositionPersistenceError extends Error {
  readonly code: "transaction_required" | "indexes_not_ready" | "persistence_failure";

  constructor(code: PositionPersistenceError["code"]) {
    super(code === "transaction_required"
      ? "An active MongoDB transaction session is required."
      : code === "indexes_not_ready"
        ? "Position indexes must be prepared before starting the transaction."
        : "Position persistence is unavailable.");
    this.name = "PositionPersistenceError";
    this.code = code;
  }
}

type PositionPersistenceDependencies = Readonly<{
  ensureIndexes: () => Promise<void>;
  findOne: (identity: PositionIdentity, session: ClientSession) => Promise<PositionDocument | null>;
  findForUser: (userId: string, session: ClientSession) => Promise<PositionDocument[]>;
  findForUserReadOnly: (userId: string) => Promise<PositionDocument[]>;
  create: (
    identity: PositionIdentity,
    state: PositionState,
    session: ClientSession,
  ) => Promise<void>;
  compareAndSet: (
    identity: PositionIdentity,
    expected: PositionUpdateExpectation,
    next: PositionWriteState,
    session: ClientSession,
  ) => Promise<boolean>;
  deleteIfUnchanged: (
    identity: PositionIdentity,
    expected: PositionUpdateExpectation,
    session: ClientSession,
  ) => Promise<boolean>;
}>;

function reservedQuantityOf(position: PositionDocument): number | null {
  const value = position.reservedQuantity === undefined ? 0 : position.reservedQuantity;
  return Number.isSafeInteger(value) && value >= 0 && value <= position.quantity ? value : null;
}

function normalizedIdentity(input: {
  userId: unknown;
  exchange: unknown;
  symbol: unknown;
}): PositionIdentity | null {
  if (!isNonBlankString(input.userId) || input.userId.length > 255) return null;
  const exchangeValue = normalizeTradingIdentifier(input.exchange);
  const exchange = EXCHANGES.find((candidate) => candidate === exchangeValue);
  const symbol = normalizeTradingIdentifier(input.symbol);
  if (exchange === undefined || !isStockSymbol(symbol)) return null;
  return { userId: input.userId, exchange, symbol };
}

function isPositionDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error) || error.code !== 11000) {
    return false;
  }
  if (!("keyPattern" in error) || typeof error.keyPattern !== "object" || error.keyPattern === null) {
    return false;
  }
  const keys = Object.keys(error.keyPattern).sort();
  const pattern = error.keyPattern as Record<string, unknown>;
  return (
    keys.length === 3 &&
    keys[0] === "exchange" &&
    keys[1] === "symbol" &&
    keys[2] === "userId" &&
    pattern.userId === 1 &&
    pattern.exchange === 1 &&
    pattern.symbol === 1
  );
}

export function createPositionPersistenceService(
  dependencies: PositionPersistenceDependencies,
) {
  let indexInitialization: Promise<void> | null = null;
  let indexesReady = false;

  async function prepare(): Promise<void> {
    indexInitialization ??= dependencies.ensureIndexes().then(() => {
      indexesReady = true;
    }).catch(() => {
      indexInitialization = null;
      throw new PositionPersistenceError("persistence_failure");
    });
    await indexInitialization;
  }

  function requireSession(session: ClientSession): void {
    if (!isActiveTransactionSession(session)) {
      throw new PositionPersistenceError("transaction_required");
    }
    if (!indexesReady) throw new PositionPersistenceError("indexes_not_ready");
  }

  async function findByIdentity(
    input: { userId: unknown; exchange: unknown; symbol: unknown },
    session: ClientSession,
  ): Promise<PositionDocument | null> {
    requireSession(session);
    const identity = normalizedIdentity(input);
    if (!identity) return null;
    try {
      return await dependencies.findOne(identity, session);
    } catch {
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function findForUser(userId: unknown, session: ClientSession): Promise<PositionDocument[]> {
    requireSession(session);
    if (!isNonBlankString(userId) || userId.length > 255) return [];
    try {
      return await dependencies.findForUser(userId, session);
    } catch {
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function listForUserReadOnly(userId: unknown): Promise<PositionDocument[]> {
    if (!isNonBlankString(userId) || userId.length > 255) {
      throw new PositionPersistenceError("persistence_failure");
    }
    try {
      return await dependencies.findForUserReadOnly(userId);
    } catch (error) {
      if (error instanceof PositionPersistenceError) throw error;
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function addPositionForPurchase(
    input: {
      userId: unknown;
      exchange: unknown;
      symbol: unknown;
      quantity: unknown;
      executionPricePaise: unknown;
    },
    session: ClientSession,
  ): Promise<PositionMutationResult> {
    requireSession(session);
    const identity = normalizedIdentity(input);
    if (!identity) return { kind: "invalid_identity" };
    if (!isPositiveSafeInteger(input.quantity) || !isPositiveSafeInteger(input.executionPricePaise)) {
      return { kind: "invalid_quantity_or_price" };
    }

    try {
      const current = await dependencies.findOne(identity, session);
      const calculation = calculateBuyCostBasis({
        existingPosition: current
          ? { quantity: current.quantity, costBasisPaise: current.costBasisPaise }
          : null,
        boughtQuantity: input.quantity,
        executionPricePaise: input.executionPricePaise,
      });
      if (!calculation.success) return { kind: "invalid_position_state" };
      const reservedQuantity = current ? reservedQuantityOf(current) : 0;
      if (reservedQuantity === null) return { kind: "invalid_position_state" };

      const next = {
        quantity: calculation.newQuantity,
        costBasisPaise: calculation.newCostBasisPaise,
      };
      if (!current) {
        try {
          await dependencies.create(identity, next, session);
          return { kind: "created", position: next };
        } catch (error) {
          if (isPositionDuplicateKeyError(error)) return { kind: "concurrent_update" };
          throw error;
        }
      }

      const updated = await dependencies.compareAndSet(
        identity,
        { quantity: current.quantity, costBasisPaise: current.costBasisPaise, reservedQuantity },
        next,
        session,
      );
      return updated ? { kind: "updated", position: next } : { kind: "concurrent_update" };
    } catch (error) {
      if (error instanceof PositionPersistenceError) throw error;
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function removePositionForSale(
    input: {
      userId: unknown;
      exchange: unknown;
      symbol: unknown;
      quantity: unknown;
    },
    session: ClientSession,
  ): Promise<PositionMutationResult> {
    requireSession(session);
    const identity = normalizedIdentity(input);
    if (!identity) return { kind: "invalid_identity" };
    if (!isPositiveSafeInteger(input.quantity)) return { kind: "invalid_quantity_or_price" };

    try {
      const current = await dependencies.findOne(identity, session);
      if (!current) return { kind: "position_not_found" };

      const availability = validateSellAvailability({
        ...identity,
        sellQuantity: input.quantity,
        position: current,
      });
      if (!availability.success) {
        return availability.error === "insufficient_position_quantity"
          ? { kind: "insufficient_quantity" }
          : { kind: "invalid_position_state" };
      }
      const reservedQuantity = reservedQuantityOf(current);
      if (reservedQuantity === null) return { kind: "invalid_position_state" };

      const calculation = calculateSellCostBasis({
        currentQuantity: current.quantity,
        currentCostBasisPaise: current.costBasisPaise,
        soldQuantity: input.quantity,
      });
      if (!calculation.success) return { kind: "invalid_position_state" };

      const expected: PositionUpdateExpectation = {
        quantity: current.quantity,
        costBasisPaise: current.costBasisPaise,
        reservedQuantity,
        minimumQuantity: input.quantity,
      };
      if (calculation.positionMustBeDeleted) {
        const deleted = await dependencies.deleteIfUnchanged(identity, expected, session);
        return deleted ? { kind: "deleted" } : { kind: "concurrent_update" };
      }

      const next = {
        quantity: calculation.remainingQuantity,
        costBasisPaise: calculation.remainingCostBasisPaise,
        reservedQuantity,
      };
      const updated = await dependencies.compareAndSet(identity, expected, next, session);
      return updated
        ? { kind: "updated", position: { quantity: next.quantity, costBasisPaise: next.costBasisPaise } }
        : { kind: "concurrent_update" };
    } catch (error) {
      if (error instanceof PositionPersistenceError) throw error;
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function reserveShares(
    input: { userId: unknown; exchange: unknown; symbol: unknown; quantity: unknown },
    session: ClientSession,
  ): Promise<PositionMutationResult> {
    requireSession(session);
    const identity = normalizedIdentity(input);
    if (!identity) return { kind: "invalid_identity" };
    if (!isPositiveSafeInteger(input.quantity)) return { kind: "invalid_quantity_or_price" };
    try {
      const current = await dependencies.findOne(identity, session);
      if (!current) return { kind: "position_not_found" };
      const reservedQuantity = reservedQuantityOf(current);
      if (reservedQuantity === null) return { kind: "invalid_position_state" };
      if (input.quantity > current.quantity - reservedQuantity) return { kind: "insufficient_quantity" };
      const next = { quantity: current.quantity, costBasisPaise: current.costBasisPaise, reservedQuantity: reservedQuantity + input.quantity };
      const updated = await dependencies.compareAndSet(
        identity,
        { quantity: current.quantity, costBasisPaise: current.costBasisPaise, reservedQuantity },
        next,
        session,
      );
      return updated ? { kind: "updated", position: { quantity: current.quantity, costBasisPaise: current.costBasisPaise } } : { kind: "concurrent_update" };
    } catch (error) {
      if (error instanceof PositionPersistenceError) throw error;
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function releaseReservedShares(
    input: { userId: unknown; exchange: unknown; symbol: unknown; quantity: unknown },
    session: ClientSession,
  ): Promise<PositionMutationResult> {
    requireSession(session);
    const identity = normalizedIdentity(input);
    if (!identity) return { kind: "invalid_identity" };
    if (!isPositiveSafeInteger(input.quantity)) return { kind: "invalid_quantity_or_price" };
    try {
      const current = await dependencies.findOne(identity, session);
      if (!current) return { kind: "position_not_found" };
      const reservedQuantity = reservedQuantityOf(current);
      if (reservedQuantity === null || reservedQuantity < input.quantity) return { kind: "invalid_position_state" };
      const next = { quantity: current.quantity, costBasisPaise: current.costBasisPaise, reservedQuantity: reservedQuantity - input.quantity };
      const updated = await dependencies.compareAndSet(
        identity,
        { quantity: current.quantity, costBasisPaise: current.costBasisPaise, reservedQuantity },
        next,
        session,
      );
      return updated ? { kind: "updated", position: { quantity: current.quantity, costBasisPaise: current.costBasisPaise } } : { kind: "concurrent_update" };
    } catch (error) {
      if (error instanceof PositionPersistenceError) throw error;
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  async function consumeReservedShares(
    input: { userId: unknown; exchange: unknown; symbol: unknown; quantity: unknown },
    session: ClientSession,
  ): Promise<PositionMutationResult> {
    requireSession(session);
    const identity = normalizedIdentity(input);
    if (!identity) return { kind: "invalid_identity" };
    if (!isPositiveSafeInteger(input.quantity)) return { kind: "invalid_quantity_or_price" };
    try {
      const current = await dependencies.findOne(identity, session);
      if (!current) return { kind: "position_not_found" };
      const reservedQuantity = reservedQuantityOf(current);
      if (reservedQuantity === null || reservedQuantity < input.quantity || input.quantity > current.quantity) {
        return { kind: "invalid_position_state" };
      }
      const calculation = calculateSellCostBasis({
        currentQuantity: current.quantity,
        currentCostBasisPaise: current.costBasisPaise,
        soldQuantity: input.quantity,
      });
      if (!calculation.success) return { kind: "invalid_position_state" };
      const expected: PositionUpdateExpectation = {
        quantity: current.quantity,
        costBasisPaise: current.costBasisPaise,
        reservedQuantity,
        minimumQuantity: input.quantity,
      };
      const nextReservedQuantity = reservedQuantity - input.quantity;
      if (calculation.positionMustBeDeleted) {
        if (nextReservedQuantity !== 0) return { kind: "invalid_position_state" };
        const deleted = await dependencies.deleteIfUnchanged(identity, expected, session);
        return deleted ? { kind: "deleted" } : { kind: "concurrent_update" };
      }
      const next = {
        quantity: calculation.remainingQuantity,
        costBasisPaise: calculation.remainingCostBasisPaise,
        reservedQuantity: nextReservedQuantity,
      };
      const updated = await dependencies.compareAndSet(identity, expected, next, session);
      return updated
        ? { kind: "updated", position: { quantity: next.quantity, costBasisPaise: next.costBasisPaise } }
        : { kind: "concurrent_update" };
    } catch (error) {
      if (error instanceof PositionPersistenceError) throw error;
      throw new PositionPersistenceError("persistence_failure");
    }
  }

  return Object.freeze({
    prepare,
    findByIdentity,
    findForUser,
    listForUserReadOnly,
    addPositionForPurchase,
    removePositionForSale,
    reserveShares,
    releaseReservedShares,
    consumeReservedShares,
  });
}

export const positionPersistence = createPositionPersistenceService({
  ensureIndexes: ensurePositionIndexes,
  findOne: (identity, session) =>
    Position.findOne(identity).session(session).exec(),
  findForUser: (userId, session) =>
    Position.find({ userId }).sort({ exchange: 1, symbol: 1 }).session(session).exec(),
  findForUserReadOnly: (userId) =>
    Position.find({ userId }).sort({ exchange: 1, symbol: 1 }).exec(),
  create: async (identity, state, session) => {
    await Position.create([{ ...identity, ...state }], { session });
  },
  compareAndSet: async (identity, expected, next, session) => {
    const quantityFilter = expected.minimumQuantity === undefined
      ? expected.quantity
      : { $eq: expected.quantity, $gte: expected.minimumQuantity };
    const result = await Position.updateOne(
      {
        ...identity,
        quantity: quantityFilter,
        costBasisPaise: expected.costBasisPaise,
        ...(expected.reservedQuantity === undefined ? {} : {
          $or: expected.reservedQuantity === 0
            ? [{ reservedQuantity: 0 }, { reservedQuantity: { $exists: false } }]
            : [{ reservedQuantity: expected.reservedQuantity }],
        }),
      },
      { $set: next },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 1;
  },
  deleteIfUnchanged: async (identity, expected, session) => {
    const result = await Position.deleteOne({
      ...identity,
      quantity: { $eq: expected.quantity, $gte: expected.minimumQuantity },
      costBasisPaise: expected.costBasisPaise,
      ...(expected.reservedQuantity === undefined ? {} : {
        $or: expected.reservedQuantity === 0
          ? [{ reservedQuantity: 0 }, { reservedQuantity: { $exists: false } }]
          : [{ reservedQuantity: expected.reservedQuantity }],
      }),
    }, { session }).exec();
    return result.deletedCount === 1;
  },
});
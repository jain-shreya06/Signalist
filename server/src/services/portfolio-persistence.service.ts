import type { ClientSession } from "mongoose";
import {
  ensurePortfolioIndexes,
  Portfolio,
  type PortfolioDocument,
} from "../models/portfolio.model.js";
import { isNonBlankString, isPositiveSafeInteger } from "../domain/trading-validation.js";
import { isActiveTransactionSession } from "./persistence-session.js";

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

export type PortfolioCashMutationResult =
  | { kind: "updated" }
  | { kind: "invalid_user_id" }
  | { kind: "invalid_amount" }
  | { kind: "insufficient_or_missing_portfolio" }
  | { kind: "missing_portfolio_or_cash_overflow" };

export class PortfolioPersistenceError extends Error {
  readonly code: "transaction_required" | "indexes_not_ready" | "persistence_failure";

  constructor(code: PortfolioPersistenceError["code"]) {
    super(code === "transaction_required"
      ? "An active MongoDB transaction session is required."
      : code === "indexes_not_ready"
        ? "Portfolio indexes must be prepared before starting the transaction."
        : "Portfolio persistence is unavailable.");
    this.name = "PortfolioPersistenceError";
    this.code = code;
  }
}

type CashGuard = Readonly<{ minimum: number; maximum: number }>;

type PortfolioPersistenceDependencies = Readonly<{
  ensureIndexes: () => Promise<void>;
  findByUser: (userId: string, session: ClientSession) => Promise<PortfolioDocument | null>;
  updateAvailableCash: (
    userId: string,
    guard: CashGuard,
    deltaPaise: number,
    session: ClientSession,
  ) => Promise<boolean>;
  transferCash?: (
    userId: string,
    fromField: "availableCashPaise" | "reservedCashPaise",
    toField: "availableCashPaise" | "reservedCashPaise",
    amountPaise: number,
    session: ClientSession,
  ) => Promise<boolean>;
}>;

function isValidUserId(userId: unknown): userId is string {
  return isNonBlankString(userId) && userId.length <= 255;
}

export function createPortfolioPersistenceService(
  dependencies: PortfolioPersistenceDependencies,
) {
  let indexInitialization: Promise<void> | null = null;
  let indexesReady = false;

  async function prepare(): Promise<void> {
    indexInitialization ??= dependencies.ensureIndexes().then(() => {
      indexesReady = true;
    }).catch(() => {
      indexInitialization = null;
      throw new PortfolioPersistenceError("persistence_failure");
    });
    await indexInitialization;
  }

  function requireSession(session: ClientSession): void {
    if (!isActiveTransactionSession(session)) {
      throw new PortfolioPersistenceError("transaction_required");
    }
    if (!indexesReady) throw new PortfolioPersistenceError("indexes_not_ready");
  }

  async function findForUser(
    userId: string,
    session: ClientSession,
  ): Promise<PortfolioDocument | null> {
    requireSession(session);
    if (!isValidUserId(userId)) return null;
    try {
      return await dependencies.findByUser(userId, session);
    } catch {
      throw new PortfolioPersistenceError("persistence_failure");
    }
  }

  async function debitAvailableCash(
    userId: string,
    amountPaise: number,
    session: ClientSession,
  ): Promise<PortfolioCashMutationResult> {
    requireSession(session);
    if (!isValidUserId(userId)) return { kind: "invalid_user_id" };
    if (!isPositiveSafeInteger(amountPaise)) return { kind: "invalid_amount" };

    try {
      const updated = await dependencies.updateAvailableCash(
        userId,
        { minimum: amountPaise, maximum: MAX_SAFE_INTEGER },
        -amountPaise,
        session,
      );
      return updated ? { kind: "updated" } : { kind: "insufficient_or_missing_portfolio" };
    } catch {
      throw new PortfolioPersistenceError("persistence_failure");
    }
  }

  async function creditAvailableCash(
    userId: string,
    amountPaise: number,
    session: ClientSession,
  ): Promise<PortfolioCashMutationResult> {
    requireSession(session);
    if (!isValidUserId(userId)) return { kind: "invalid_user_id" };
    if (!isPositiveSafeInteger(amountPaise)) return { kind: "invalid_amount" };

    const maximumExistingBalance = MAX_SAFE_INTEGER - amountPaise;
    if (maximumExistingBalance < 0) return { kind: "missing_portfolio_or_cash_overflow" };

    try {
      const updated = await dependencies.updateAvailableCash(
        userId,
        { minimum: 0, maximum: maximumExistingBalance },
        amountPaise,
        session,
      );
      return updated ? { kind: "updated" } : { kind: "missing_portfolio_or_cash_overflow" };
    } catch {
      throw new PortfolioPersistenceError("persistence_failure");
    }
  }

  async function reserveAvailableCash(
    userId: string,
    amountPaise: number,
    session: ClientSession,
  ): Promise<PortfolioCashMutationResult> {
    requireSession(session);
    if (!isValidUserId(userId)) return { kind: "invalid_user_id" };
    if (!isPositiveSafeInteger(amountPaise)) return { kind: "invalid_amount" };
    if (!dependencies.transferCash) throw new PortfolioPersistenceError("persistence_failure");
    try {
      const updated = await dependencies.transferCash(
        userId,
        "availableCashPaise",
        "reservedCashPaise",
        amountPaise,
        session,
      );
      return updated ? { kind: "updated" } : { kind: "insufficient_or_missing_portfolio" };
    } catch {
      throw new PortfolioPersistenceError("persistence_failure");
    }
  }

  async function releaseReservedCash(
    userId: string,
    amountPaise: number,
    session: ClientSession,
  ): Promise<PortfolioCashMutationResult> {
    requireSession(session);
    if (!isValidUserId(userId)) return { kind: "invalid_user_id" };
    if (!isPositiveSafeInteger(amountPaise)) return { kind: "invalid_amount" };
    if (!dependencies.transferCash) throw new PortfolioPersistenceError("persistence_failure");
    try {
      const updated = await dependencies.transferCash(
        userId,
        "reservedCashPaise",
        "availableCashPaise",
        amountPaise,
        session,
      );
      return updated ? { kind: "updated" } : { kind: "insufficient_or_missing_portfolio" };
    } catch {
      throw new PortfolioPersistenceError("persistence_failure");
    }
  }

  return Object.freeze({
    prepare,
    findForUser,
    debitAvailableCash,
    creditAvailableCash,
    reserveAvailableCash,
    releaseReservedCash,
  });
}

export const portfolioPersistence = createPortfolioPersistenceService({
  ensureIndexes: ensurePortfolioIndexes,
  findByUser: (userId, session) => Portfolio.findOne({ userId }).session(session).exec(),
  updateAvailableCash: async (userId, guard, deltaPaise, session) => {
    const update = await Portfolio.updateOne(
      {
        userId,
        availableCashPaise: { $gte: guard.minimum, $lte: guard.maximum },
        $expr: {
          $cond: [
            { $isNumber: "$availableCashPaise" },
            {
              $and: [
                { $eq: [{ $mod: ["$availableCashPaise", 1] }, 0] },
                { $gte: ["$availableCashPaise", guard.minimum] },
                { $lte: ["$availableCashPaise", guard.maximum] },
              ],
            },
            false,
          ],
        },
      },
      { $inc: { availableCashPaise: deltaPaise } },
      { session, runValidators: true },
    ).exec();
    return update.modifiedCount === 1;
  },
  transferCash: async (userId, fromField, toField, amountPaise, session) => {
    const validBalance = (field: "availableCashPaise" | "reservedCashPaise") => ({
      $cond: [
        { $isNumber: `$${field}` },
        {
          $and: [
            { $eq: [{ $mod: [`$${field}`, 1] }, 0] },
            { $gte: [`$${field}`, 0] },
            { $lte: [`$${field}`, MAX_SAFE_INTEGER] },
          ],
        },
        false,
      ],
    });
    const result = await Portfolio.updateOne(
      {
        userId,
        $expr: {
          $and: [
            validBalance("availableCashPaise"),
            validBalance("reservedCashPaise"),
            { $lte: [{ $add: ["$availableCashPaise", "$reservedCashPaise"] }, MAX_SAFE_INTEGER] },
            { $gte: [`$${fromField}`, amountPaise] },
            { $lte: [`$${toField}`, MAX_SAFE_INTEGER - amountPaise] },
          ],
        },
      },
      { $inc: { [fromField]: -amountPaise, [toField]: amountPaise } },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 1;
  },
});
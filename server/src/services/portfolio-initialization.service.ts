import {
  ensurePortfolioIndexes,
  Portfolio,
  type PortfolioDocument,
} from "../models/portfolio.model.js";

export const STARTING_CASH_PAISE = 100_000_000;

type PortfolioInsertFields = Pick<
  PortfolioDocument,
  "userId" | "currency" | "availableCashPaise" | "reservedCashPaise" | "lastResetAt"
> & { updatedAt: Date };

type PortfolioUpsert = {
  $setOnInsert: PortfolioInsertFields;
};

type PortfolioUpsertOptions = {
  upsert: true;
  new: true;
  runValidators: true;
  setDefaultsOnInsert: false;
  timestamps: { updatedAt: false };
};

type PortfolioInitializationDependencies = {
  ensureIndexes: () => Promise<void>;
  findOneAndUpdate: (
    userId: string,
    update: PortfolioUpsert,
    options: PortfolioUpsertOptions,
  ) => Promise<PortfolioDocument | null>;
  findOne: (userId: string) => Promise<PortfolioDocument | null>;
  now: () => Date;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUserIdDuplicateKeyError(error: unknown): boolean {
  if (!isRecord(error) || error.code !== 11000 || !isRecord(error.keyPattern)) return false;

  const keys = Object.keys(error.keyPattern);
  return keys.length === 1 && error.keyPattern.userId === 1;
}

export function createPortfolioInitializationService(
  dependencies: PortfolioInitializationDependencies,
): (userId: string) => Promise<PortfolioDocument> {
  let indexInitialization: Promise<void> | null = null;

  function ensureIndexesOnce(): Promise<void> {
    indexInitialization ??= dependencies.ensureIndexes().catch((error: unknown) => {
      indexInitialization = null;
      throw error;
    });
    return indexInitialization;
  }

  return async function initializePortfolio(userId: string): Promise<PortfolioDocument> {
    if (typeof userId !== "string" || userId.trim().length === 0) {
      throw new TypeError("A valid user ID is required.");
    }

    await ensureIndexesOnce();

    try {
      const portfolio = await dependencies.findOneAndUpdate(
        userId,
        {
          $setOnInsert: {
            userId,
            currency: "INR",
            availableCashPaise: STARTING_CASH_PAISE,
            reservedCashPaise: 0,
            lastResetAt: null,
            updatedAt: dependencies.now(),
          },
        },
        {
          upsert: true,
          new: true,
          runValidators: true,
          setDefaultsOnInsert: false,
          timestamps: { updatedAt: false },
        },
      );

      if (!portfolio) throw new Error("Portfolio initialization did not return a document.");
      return portfolio;
    } catch (error) {
      if (!isUserIdDuplicateKeyError(error)) throw error;

      const existingPortfolio = await dependencies.findOne(userId);
      if (existingPortfolio) return existingPortfolio;
      throw error;
    }
  };
}

export const initializePortfolio = createPortfolioInitializationService({
  ensureIndexes: ensurePortfolioIndexes,
  findOneAndUpdate: (userId, update, options) =>
    Portfolio.findOneAndUpdate(
      { userId },
      update,
      options,
    ).exec(),
  findOne: (userId) => Portfolio.findOne({ userId }).exec(),
  now: () => new Date(),
});

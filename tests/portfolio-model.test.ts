import assert from "node:assert/strict";
import test from "node:test";
import { Portfolio, PortfolioSchema } from "../server/src/models/portfolio.model.ts";

test("portfolio schema uses the required collection, fields, defaults, and timestamps", () => {
  const portfolio = new Portfolio({ userId: "auth-user-123" });

  assert.equal(Portfolio.collection.name, "portfolios");
  assert.equal(portfolio.currency, "INR");
  assert.equal(portfolio.availableCashPaise, 100_000_000);
  assert.equal(portfolio.reservedCashPaise, 0);
  assert.equal(portfolio.lastResetAt, null);
  assert.equal(PortfolioSchema.options.timestamps, true);
  assert.deepEqual(Object.keys(PortfolioSchema.paths).sort(), [
    "_id",
    "availableCashPaise",
    "createdAt",
    "currency",
    "lastResetAt",
    "reservedCashPaise",
    "updatedAt",
    "userId",
  ]);
});

test("portfolio requires an immutable user id and declares its unique index", () => {
  const missingUserId = new Portfolio();
  assert.equal(missingUserId.validateSync()?.errors.userId?.kind, "required");
  assert.equal(PortfolioSchema.path("userId").options.immutable, true);
  assert.equal(PortfolioSchema.path("currency").options.immutable, true);

  const userIdIndex = PortfolioSchema.indexes().find(([, options]) =>
    options.name === "uniq_portfolios_userId",
  );
  assert.ok(userIdIndex);
  assert.deepEqual(userIdIndex[0], { userId: 1 });
  assert.equal(userIdIndex[1].unique, true);
  assert.equal(userIdIndex[1].name, "uniq_portfolios_userId");
});

test("portfolio cash values must be non-negative safe integers", () => {
  const invalidAmounts = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
  ];

  for (const field of ["availableCashPaise", "reservedCashPaise"] as const) {
    for (const invalidAmount of invalidAmounts) {
      const portfolio = new Portfolio({ userId: "auth-user-123", [field]: invalidAmount });
      assert.ok(
        portfolio.validateSync()?.errors[field],
        `${field} should reject ${String(invalidAmount)}`,
      );
    }
  }

  const validPortfolio = new Portfolio({
    userId: "auth-user-123",
    availableCashPaise: Number.MAX_SAFE_INTEGER,
    reservedCashPaise: 0,
  });
  assert.equal(validPortfolio.validateSync(), undefined);
});

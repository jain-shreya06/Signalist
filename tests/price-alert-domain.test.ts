import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluatePriceAlert,
  parsePriceAlertListQuery,
  validatePriceAlertConfiguration,
} from "../server/src/domain/price-alert.ts";
import { createPriceAlertFixture, FIXED_NOW } from "./helpers/price-alert-fixture.ts";

function configuration(value: Record<string, unknown> = {}) {
  return validatePriceAlertConfiguration({ exchange: "NSE", symbol: "RELIANCE", condition: "ABOVE", thresholdPaise: 250_000, ...value });
}

function quote(overrides: Record<string, unknown> = {}) {
  return {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "trusted-provider",
    providerAt: new Date(FIXED_NOW.getTime() - 1_000),
    fetchedAt: new Date(FIXED_NOW.getTime() - 500),
    dataMode: "realtime",
    freshness: "fresh",
    lastTradedPricePaise: 250_000,
    openPaise: 249_000,
    highPaise: 251_000,
    lowPaise: 248_000,
    previousClosePaise: 248_500,
    volume: { value: 100, unit: "SHARES" },
    ...overrides,
  };
}

test("price alert validation normalizes NSE/BSE exchange-aware identities and supports only ABOVE/BELOW", () => {
  const above = configuration({ exchange: "nse", symbol: " reliance ", label: "  Review   later " });
  assert.equal(above.success, true);
  if (above.success) {
    assert.deepEqual(above.configuration.instrument, { exchange: "NSE", symbol: "RELIANCE" });
    assert.equal(above.configuration.instrumentKey, "NSE:RELIANCE");
    assert.equal(above.configuration.label, "Review later");
  }
  const below = configuration({ exchange: "bse", symbol: "500325", condition: "BELOW" });
  assert.equal(below.success, true);
  if (below.success) assert.equal(below.configuration.instrumentKey, "BSE:500325");
  assert.notEqual("NSE:500325", "BSE:500325");
});

test("price alert validation rejects unsupported identities, conditions, thresholds, labels, and forged owner keys", () => {
  assert.equal(configuration({ exchange: "NASDAQ" }).success, false);
  assert.equal(configuration({ symbol: undefined }).success, false);
  assert.equal(configuration({ condition: "PERCENT_CHANGE" }).success, false);
  assert.equal(configuration({ thresholdPaise: 0 }).success, false);
  assert.equal(configuration({ thresholdPaise: -1 }).success, false);
  assert.equal(configuration({ thresholdPaise: 1.5 }).success, false);
  assert.equal(configuration({ thresholdPaise: Number.MAX_SAFE_INTEGER + 1 }).success, false);
  assert.equal(configuration({ label: "\ninvalid" }).success, false);
  assert.equal(configuration({ label: "x".repeat(121) }).success, false);
  assert.equal(configuration({ userId: "forged-owner" }).success, false);
});

test("price alert list query validates owner-independent filters and bounded pagination", () => {
  const parsed = parsePriceAlertListQuery({ page: "3", pageSize: "10", status: "DISABLED", exchange: "bse", symbol: "500325" });
  assert.equal(parsed.success, true);
  if (parsed.success) assert.deepEqual(parsed.query, {
    page: 3,
    pageSize: 10,
    offset: 20,
    filters: { status: "DISABLED", exchange: "BSE", symbol: "500325" },
  });
  assert.equal(parsePriceAlertListQuery({ pageSize: "101" }).success, false);
  assert.equal(parsePriceAlertListQuery({ page: "1.5" }).success, false);
  assert.equal(parsePriceAlertListQuery({ userId: "another-user" }).success, false);
});

test("ABOVE and BELOW evaluation use inclusive integer-paise comparisons", async () => {
  const { service } = createPriceAlertFixture();
  const aboveCreated = await service.create("owner", { exchange: "NSE", symbol: "RELIANCE", condition: "ABOVE", thresholdPaise: 250_000 }, "price-alert-above-001");
  const belowCreated = await service.create("owner", { exchange: "NSE", symbol: "RELIANCE", condition: "BELOW", thresholdPaise: 250_000 }, "price-alert-below-001");
  assert.equal(aboveCreated.kind, "created");
  assert.equal(belowCreated.kind, "created");
  if (aboveCreated.kind !== "created" || belowCreated.kind !== "created") return;

  for (const [alert, price, expected] of [
    [aboveCreated.alert, 250_000, "condition_met"],
    [aboveCreated.alert, 250_001, "condition_met"],
    [aboveCreated.alert, 249_999, "condition_not_met"],
    [belowCreated.alert, 250_000, "condition_met"],
    [belowCreated.alert, 249_999, "condition_met"],
    [belowCreated.alert, 250_001, "condition_not_met"],
  ] as const) {
    assert.equal(evaluatePriceAlert(alert, quote({ lastTradedPricePaise: price }), FIXED_NOW).kind, expected);
  }
});

test("evaluation rejects malformed, mismatched, stale, future, unavailable, and ineligible observations", async () => {
  const { service } = createPriceAlertFixture();
  const created = await service.create("owner", { exchange: "NSE", symbol: "RELIANCE", condition: "ABOVE", thresholdPaise: 250_000 }, "price-alert-eval-001");
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  assert.equal(evaluatePriceAlert(created.alert, quote({ lastTradedPricePaise: 1.5 }), FIXED_NOW).kind, "invalid_observation");
  for (const invalidPrice of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(evaluatePriceAlert(created.alert, quote({ lastTradedPricePaise: invalidPrice }), FIXED_NOW).kind, "invalid_observation");
  }
  assert.equal(evaluatePriceAlert(created.alert, quote({ freshness: "stale" }), FIXED_NOW).kind, "stale_observation");
  assert.equal(evaluatePriceAlert(created.alert, quote({ providerAt: new Date(FIXED_NOW.getTime() - 300_001) }), FIXED_NOW).kind, "stale_observation");
  assert.equal(evaluatePriceAlert(created.alert, quote({
    providerAt: new Date(FIXED_NOW.getTime() + 1_000),
    fetchedAt: new Date(FIXED_NOW.getTime() + 1_500),
  }), FIXED_NOW).kind, "stale_observation");
  assert.equal(evaluatePriceAlert(created.alert, quote({ fetchedAt: new Date(FIXED_NOW.getTime() + 1_000) }), FIXED_NOW).kind, "stale_observation");
  assert.equal(evaluatePriceAlert(created.alert, quote({ exchange: "BSE" }), FIXED_NOW).kind, "instrument_mismatch");
  assert.equal(evaluatePriceAlert(created.alert, { ...quote(), providerId: "" }, FIXED_NOW).kind, "invalid_observation");
  assert.equal(evaluatePriceAlert(created.alert, quote({ providerAt: "invalid-timestamp" }), FIXED_NOW).kind, "invalid_observation");
  const disabled = { ...created.alert, status: "DISABLED" as const };
  assert.equal(evaluatePriceAlert(disabled, quote(), FIXED_NOW).kind, "not_eligible");
  assert.equal(evaluatePriceAlert(created.alert, quote(), new Date(Number.NaN)).kind, "invalid_observation");
});

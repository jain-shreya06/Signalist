import assert from "node:assert/strict";
import test from "node:test";
import { createPriceAlertFixture, FIXED_NOW } from "./helpers/price-alert-fixture.ts";

const configuration = { exchange: "NSE", symbol: "RELIANCE", condition: "ABOVE", thresholdPaise: 250_000 };

function validQuote() {
  return {
    exchange: "NSE",
    symbol: "RELIANCE",
    currency: "INR",
    providerId: "verified-market-provider",
    providerAt: new Date(FIXED_NOW.getTime() - 1_000),
    fetchedAt: new Date(FIXED_NOW.getTime() - 500),
    dataMode: "realtime",
    freshness: "fresh",
    lastTradedPricePaise: 250_001,
    openPaise: 249_000,
    highPaise: 251_000,
    lowPaise: 248_000,
    previousClosePaise: 248_500,
    volume: { value: 100, unit: "SHARES" },
  };
}

test("creation is owner-scoped and idempotent while distinct keys permit intentionally identical alerts", async () => {
  const { service } = createPriceAlertFixture();
  const first = await service.create("user-a", configuration, "price-alert-key-0001");
  const replay = await service.create("user-a", configuration, "price-alert-key-0001");
  const conflict = await service.create("user-a", { ...configuration, thresholdPaise: 250_100 }, "price-alert-key-0001");
  const intentional = await service.create("user-a", configuration, "price-alert-key-0002");
  const otherOwner = await service.create("user-b", configuration, "price-alert-key-0001");
  assert.equal(first.kind, "created");
  assert.equal(replay.kind, "replayed");
  assert.equal(conflict.kind, "idempotency_conflict");
  assert.equal(intentional.kind, "created");
  assert.equal(otherOwner.kind, "created");
  if (first.kind === "created" && replay.kind === "replayed" && intentional.kind === "created") {
    assert.equal(first.alert.id, replay.alert.id);
    assert.notEqual(first.alert.id, intentional.alert.id);
    assert.equal(first.alert.status, "ACTIVE");
    assert.equal(first.alert.triggeredAt, null);
    assert.equal(first.alert.triggeredPricePaise, null);
  }
  assert.equal((await service.create("", configuration, "price-alert-key-0003")).kind, "invalid_user");
  assert.equal((await service.create("user-a", configuration, "short")).kind, "invalid_idempotency_key");
});

test("simultaneous create attempts with the same owner key resolve to one alert", async () => {
  const { service, records } = createPriceAlertFixture();
  const results = await Promise.all([
    service.create("user-a", configuration, "price-alert-concurrent-0001"),
    service.create("user-a", configuration, "price-alert-concurrent-0001"),
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["created", "replayed"]);
  assert.equal(records.size, 1);
});

test("list, get, update, and lifecycle operations preserve owner isolation and terminal states", async () => {
  const { service } = createPriceAlertFixture();
  const created = await service.create("user-a", configuration, "price-alert-crud-0001");
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  const id = created.alert.id;

  assert.equal((await service.get("user-b", id)).kind, "not_found");
  assert.equal((await service.update("user-b", id, { ...configuration, thresholdPaise: 260_000 })).kind, "not_found");
  assert.equal((await service.disable("user-b", id)).kind, "not_found");
  assert.equal((await service.enable("user-b", id)).kind, "not_found");
  assert.equal((await service.cancel("user-b", id)).kind, "not_found");

  const updated = await service.update("user-a", id, { ...configuration, thresholdPaise: 260_000, label: "Edited" });
  assert.equal(updated.kind, "updated");
  if (updated.kind === "updated") assert.equal(updated.alert.thresholdPaise, 260_000);
  assert.equal((await service.disable("user-a", id)).kind, "updated");
  assert.equal((await service.update("user-a", id, { ...configuration, thresholdPaise: 270_000 })).kind, "updated");
  assert.equal((await service.enable("user-a", id)).kind, "updated");
  assert.equal((await service.cancel("user-a", id)).kind, "updated");
  assert.equal((await service.enable("user-a", id)).kind, "invalid_transition");
  assert.equal((await service.update("user-a", id, configuration)).kind, "invalid_transition");
  assert.equal((await service.cancel("user-a", id)).kind, "updated");

  const listing = await service.list("user-a", { page: "1", pageSize: "20" });
  assert.equal(listing.kind, "listed");
  if (listing.kind === "listed") {
    assert.equal(listing.totalItems, 1);
    assert.equal(listing.items[0]?.status, "CANCELLED");
  }
  const foreignList = await service.list("user-b", {});
  assert.equal(foreignList.kind, "listed");
  if (foreignList.kind === "listed") assert.equal(foreignList.totalItems, 0);
});

test("one valid observation conditionally triggers once and records only actual provenance values", async () => {
  const { service, records } = createPriceAlertFixture();
  const created = await service.create("user-a", configuration, "price-alert-eval-0001");
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  const [first, repeated] = await Promise.all([
    service.evaluateObservation("user-a", created.alert.id, validQuote()),
    service.evaluateObservation("user-a", created.alert.id, validQuote()),
  ]);
  const results = [first, repeated];
  assert.equal(results.filter((result) => result.kind === "evaluated" && result.alert?.status === "TRIGGERED").length, 1);
  const persisted = records.get(created.alert.id);
  assert.equal(persisted?.status, "TRIGGERED");
  assert.equal(persisted?.triggeredPricePaise, 250_001);
  assert.equal(persisted?.triggeredAt?.toISOString(), new Date(FIXED_NOW.getTime() - 1_000).toISOString());
  assert.equal((await service.evaluateObservation("user-a", created.alert.id, validQuote())).kind, "evaluated");
});

test("condition misses and rejected observations leave alerts untriggered", async () => {
  const { service, records } = createPriceAlertFixture();
  const created = await service.create("user-a", configuration, "price-alert-eval-0002");
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  const nonMatch = await service.evaluateObservation("user-a", created.alert.id, { ...validQuote(), lastTradedPricePaise: 249_999 });
  assert.equal(nonMatch.kind, "evaluated");
  if (nonMatch.kind === "evaluated") assert.equal(nonMatch.evaluation.kind, "condition_not_met");
  const stale = await service.evaluateObservation("user-a", created.alert.id, { ...validQuote(), freshness: "stale" });
  assert.equal(stale.kind, "evaluated");
  if (stale.kind === "evaluated") assert.equal(stale.evaluation.kind, "stale_observation");
  assert.equal(records.get(created.alert.id)?.status, "ACTIVE");
  assert.equal(records.get(created.alert.id)?.triggeredAt, null);
  assert.equal(records.get(created.alert.id)?.triggeredPricePaise, null);
});

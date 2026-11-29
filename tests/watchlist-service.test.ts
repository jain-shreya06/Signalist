import assert from "node:assert/strict";
import test from "node:test";
import {
  WATCHLIST_LIMITS,
  type WatchlistInstrument,
  type WatchlistRecord,
} from "../server/src/domain/watchlists/watchlist.types.ts";
import { createWatchlistService } from "../server/src/services/watchlist.service.ts";
import { createWatchlistFixture } from "./helpers/watchlist-fixture.ts";

const NOW = new Date("2026-03-01T10:00:00.000Z");

function createServiceFixture() {
  const fixture = createWatchlistFixture();
  return {
    ...fixture,
    service: createWatchlistService(fixture.repository, () => new Date(NOW)),
  };
}

test("watchlist service rejects missing owners and validates names before persistence", async () => {
  const { service, records } = createServiceFixture();
  assert.deepEqual(await service.list(""), { success: false, error: "unauthorized" });
  assert.deepEqual(await service.create("user-a", "   "), { success: false, error: "invalid_name" });
  assert.equal(records.size, 0);
  assert.deepEqual(await service.create("user-a", "  My   list ").then((result) =>
    result.success ? { success: true, name: result.value.name, nameKey: result.value.nameKey } : result,
  ), { success: true, name: "My list", nameKey: "my list" });
});

test("watchlist names are unique per owner but same names are allowed for different users", async () => {
  const { service } = createServiceFixture();
  const first = await service.create("user-a", "Daily ideas");
  assert.equal(first.success, true);
  assert.deepEqual(await service.create("user-a", " DAILY   IDEAS "), { success: false, error: "duplicate_name" });
  const otherOwner = await service.create("user-b", "Daily ideas");
  assert.equal(otherOwner.success, true);

  for (let index = 1; index < WATCHLIST_LIMITS.maxWatchlistsPerUser; index += 1) {
    assert.equal((await service.create("user-a", `Watchlist ${index}`)).success, true);
  }
  assert.deepEqual(await service.create("user-a", "One too many"), {
    success: false,
    error: "watchlist_limit_reached",
  });
});

test("CRUD operations remain owner-scoped and return not-found for other users", async () => {
  const { service } = createServiceFixture();
  const created = await service.create("user-a", "Primary");
  assert.equal(created.success, true);
  if (!created.success) return;

  assert.deepEqual(await service.get("user-b", created.value.id), { success: false, error: "watchlist_not_found" });
  assert.deepEqual(await service.rename("user-b", created.value.id, "Stolen"), { success: false, error: "watchlist_not_found" });
  assert.deepEqual(await service.remove("user-b", created.value.id), { success: false, error: "watchlist_not_found" });
  const renamed = await service.rename("user-a", created.value.id, "  Core   holdings ");
  assert.equal(renamed.success, true);
  if (renamed.success) assert.equal(renamed.value.name, "Core holdings");
  assert.deepEqual(await service.remove("user-a", created.value.id), { success: true, value: { deleted: true } });
  assert.deepEqual(await service.get("user-a", created.value.id), { success: false, error: "watchlist_not_found" });
});

test("renaming to the existing normalized name is a no-op without a database revision change", async () => {
  const { service, records } = createServiceFixture();
  const created = await service.create("user-a", "Primary");
  assert.equal(created.success, true);
  if (!created.success) return;
  const beforeRevision = records.get("user-a")?.revision;
  const renamed = await service.rename("user-a", created.value.id, " Primary ");
  assert.equal(renamed.success, true);
  assert.equal(records.get("user-a")?.revision, beforeRevision);
});

test("instrument add/remove uses exchange plus canonical symbol and records stable metadata", async () => {
  const { service } = createServiceFixture();
  const created = await service.create("user-a", "Equities");
  assert.equal(created.success, true);
  if (!created.success) return;

  const nse = await service.addInstrument("user-a", created.value.id, { exchange: "nse", symbol: " reliance " });
  const bse = await service.addInstrument("user-a", created.value.id, { exchange: "BSE", symbol: "RELIANCE" });
  assert.equal(nse.success, true);
  assert.equal(bse.success, true);
  if (nse.success && bse.success) {
    assert.notEqual(nse.value.id, bse.value.id);
    assert.equal(nse.value.exchange, "NSE");
    assert.equal(bse.value.exchange, "BSE");
    assert.equal(nse.value.symbol, "RELIANCE");
    assert.equal(nse.value.addedAt.toISOString(), NOW.toISOString());
  }
  assert.deepEqual(await service.addInstrument("user-a", created.value.id, { exchange: "NSE", symbol: "RELIANCE" }), {
    success: false,
    error: "duplicate_instrument",
  });
  assert.deepEqual(await service.addInstrument("user-a", created.value.id, { exchange: "NYSE", symbol: "RELIANCE" }), {
    success: false,
    error: "invalid_instrument",
  });
  assert.deepEqual(await service.removeInstrument("user-b", created.value.id, { exchange: "NSE", symbol: "RELIANCE" }), {
    success: false,
    error: "watchlist_not_found",
  });
  assert.deepEqual(await service.removeInstrument("user-a", created.value.id, { exchange: "NSE", symbol: "UNKNOWN" }), {
    success: false,
    error: "instrument_not_found",
  });
  assert.deepEqual(await service.removeInstrument("user-a", created.value.id, { exchange: "NSE", symbol: "RELIANCE" }), {
    success: true,
    value: { removed: true },
  });
  const detail = await service.get("user-a", created.value.id);
  assert.equal(detail.success && detail.value.instrumentCount, 1);
  assert.equal(detail.success && detail.value.instruments[0]?.exchange, "BSE");
});

test("watchlist instrument lookup deduplicates persisted exchange identities and signals committed mutations", async () => {
  const fixture = createWatchlistFixture();
  const changedUsers: string[] = [];
  const service = createWatchlistService(fixture.repository, () => new Date(NOW), (userId) => changedUsers.push(userId));
  const created = await service.create("user-a", "Streaming set");
  assert.equal(created.success, true);
  if (!created.success) return;

  await service.addInstrument("user-a", created.value.id, { exchange: "NSE", symbol: "RELIANCE" });
  await service.addInstrument("user-a", created.value.id, { exchange: "BSE", symbol: "RELIANCE" });
  const identities = await service.listInstrumentIdentities("user-a");
  assert.deepEqual(identities, {
    success: true,
    value: [
      { exchange: "NSE", symbol: "RELIANCE" },
      { exchange: "BSE", symbol: "RELIANCE" },
    ],
  });
  assert.deepEqual(changedUsers, ["user-a", "user-a", "user-a"]);
});

test("atomic repository contract reports only one concurrent duplicate creation as successful", async () => {
  const { service } = createServiceFixture();
  const results = await Promise.all([
    service.create("user-a", "Concurrent"),
    service.create("user-a", " concurrent "),
  ]);
  assert.equal(results.filter((result) => result.success).length, 1);
  assert.equal(results.filter((result) => !result.success && result.error === "duplicate_name").length, 1);
});

test("stable reorder validates complete unique identities and detects stale revisions", async () => {
  const { service, repository } = createServiceFixture();
  const first = await service.create("user-a", "First");
  const second = await service.create("user-a", "Second");
  assert.equal(first.success && second.success, true);
  if (!first.success || !second.success) return;

  assert.deepEqual(await service.reorderWatchlists("user-a", [first.value.id, first.value.id]), {
    success: false,
    error: "invalid_order",
  });
  assert.deepEqual(await service.reorderWatchlists("user-a", [first.value.id]), {
    success: false,
    error: "invalid_order",
  });
  const reordered = await service.reorderWatchlists("user-a", [second.value.id, first.value.id]);
  assert.equal(reordered.success, true);
  if (reordered.success) assert.deepEqual(reordered.value.map((item) => item.id), [second.value.id, first.value.id]);

  const current = await repository.listForUser("user-a");
  const results = await Promise.all([
    repository.reorderWatchlistsForUser("user-a", current.revision, [first.value.id, second.value.id]),
    repository.reorderWatchlistsForUser("user-a", current.revision, [second.value.id, first.value.id]),
  ]);
  assert.equal(results.filter((result) => result === "updated").length, 1);
  assert.equal(results.filter((result) => result === "concurrent_modification").length, 1);
});

test("watchlist instrument count limit is enforced before a new persistence mutation", async () => {
  const { service, seed, records } = createServiceFixture();
  const listId = "000000000000000000000abc";
  const instruments: WatchlistInstrument[] = Array.from({ length: WATCHLIST_LIMITS.maxInstrumentsPerWatchlist }, (_, index) => ({
    id: (index + 1).toString(16).padStart(24, "0"),
    exchange: "NSE",
    symbol: `S${index}`,
    addedAt: new Date(NOW),
  }));
  const watchlist: WatchlistRecord = {
    id: listId,
    name: "Full",
    nameKey: "full",
    instrumentCount: instruments.length,
    instruments,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  };
  seed("user-a", { revision: 1, watchlists: [watchlist] });
  const result = await service.addInstrument("user-a", listId, { exchange: "BSE", symbol: "RELIANCE" });
  assert.deepEqual(result, { success: false, error: "instrument_limit_reached" });
  assert.equal(records.get("user-a")?.watchlists[0]?.instrumentCount, WATCHLIST_LIMITS.maxInstrumentsPerWatchlist);
});

test("persistence failures become generic errors without exposing internal diagnostics", async () => {
  const fixture = createWatchlistFixture();
  const service = createWatchlistService(fixture.repository, () => new Date(NOW));
  fixture.failPersistence();
  const result = await service.list("user-a");
  assert.deepEqual(result, { success: false, error: "unavailable" });
  assert.doesNotMatch(JSON.stringify(result), /private persistence diagnostic/);
});
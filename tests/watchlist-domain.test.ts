import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeWatchlistInstrument,
  normalizeWatchlistName,
  WATCHLIST_LIMITS,
} from "../server/src/domain/watchlists/watchlist.types.ts";
import {
  WatchlistCollection,
  WatchlistCollectionSchema,
} from "../server/src/models/watchlist-collection.model.ts";

test("watchlist names are trimmed, whitespace-normalized and compared case-insensitively", () => {
  assert.deepEqual(normalizeWatchlistName("  Long-term   ideas "), {
    success: true,
    name: "Long-term ideas",
    nameKey: "long-term ideas",
  });
  assert.equal(normalizeWatchlistName("\n\t ").success, false);
  assert.equal(normalizeWatchlistName("Name\u0000").success, false);
  assert.equal(normalizeWatchlistName("x".repeat(WATCHLIST_LIMITS.maxNameLength + 1)).success, false);
  const uppercaseName = normalizeWatchlistName("  LONG-TERM IDEAS ");
  const mixedCaseName = normalizeWatchlistName("Long-term ideas");
  assert.equal(uppercaseName.success && mixedCaseName.success && uppercaseName.nameKey === mixedCaseName.nameKey, true);
});

test("instrument normalization reuses the canonical NSE/BSE exchange-aware identity", () => {
  assert.deepEqual(normalizeWatchlistInstrument({ exchange: " nse ", symbol: " reliance " }), {
    success: true,
    instrument: { exchange: "NSE", symbol: "RELIANCE" },
  });
  assert.deepEqual(normalizeWatchlistInstrument({ exchange: "bse", symbol: "500325" }), {
    success: true,
    instrument: { exchange: "BSE", symbol: "500325" },
  });
  assert.equal(normalizeWatchlistInstrument({ exchange: "NYSE", symbol: "RELIANCE" }).success, false);
  assert.equal(normalizeWatchlistInstrument({ exchange: "NSE", symbol: "../RELIANCE" }).success, false);
  assert.equal(normalizeWatchlistInstrument({ exchange: "NSE", symbol: "" }).success, false);
});

test("watchlist schema declares a unique owner query index and no conflicting instrument indexes", () => {
  assert.equal(WatchlistCollectionSchema.options.collection, "watchlist_collections");
  const indexes = WatchlistCollectionSchema.indexes();
  assert.deepEqual(indexes[0]?.[0], { userId: 1 });
  assert.equal(indexes[0]?.[1].unique, true);
  assert.equal(indexes[0]?.[1].name, "uniq_watchlist_collections_userId");
  assert.equal(indexes.length, 1);
});

test("Mongoose validates schema values and normalizes embedded exchange and symbol fields", () => {
  const watchlists = new WatchlistCollection({
    userId: "authenticated-user",
    revision: 0,
    watchlistCount: 1,
    watchlists: [{
      name: "  Main   board ",
      nameKey: "main board",
      instrumentCount: 1,
      instruments: [{ exchange: "nse", symbol: " reliance ", addedAt: new Date("2026-02-01T10:00:00.000Z") }],
      createdAt: new Date("2026-02-01T09:00:00.000Z"),
      updatedAt: new Date("2026-02-01T10:00:00.000Z"),
    }],
  });

  assert.equal(watchlists.validateSync(), undefined);
  assert.equal(watchlists.watchlists[0]?.name, "Main board");
  assert.equal(watchlists.watchlists[0]?.instruments[0]?.exchange, "NSE");
  assert.equal(watchlists.watchlists[0]?.instruments[0]?.symbol, "RELIANCE");

  const duplicateIdentity = new WatchlistCollection({
    userId: "authenticated-user",
    watchlistCount: 1,
    watchlists: [{
      name: "Duplicates",
      nameKey: "duplicates",
      instrumentCount: 2,
      instruments: [
        { exchange: "NSE", symbol: "RELIANCE", addedAt: new Date() },
        { exchange: "nse", symbol: " reliance ", addedAt: new Date() },
      ],
    }],
  });
  assert.ok(duplicateIdentity.validateSync());

  const invalid = new WatchlistCollection({
    userId: " ",
    watchlistCount: WATCHLIST_LIMITS.maxWatchlistsPerUser + 1,
    watchlists: [{
      name: " ",
      nameKey: " ",
      instrumentCount: WATCHLIST_LIMITS.maxInstrumentsPerWatchlist + 1,
      instruments: [{ exchange: "NYSE", symbol: "../unsafe", addedAt: new Date() }],
    }],
  });
  assert.ok(invalid.validateSync());
});
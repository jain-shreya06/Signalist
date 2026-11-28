import assert from "node:assert/strict";
import { createElement } from "react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import {
  createWatchlistApi,
  normalizeWatchlistIdentity,
  parseWatchlist,
  WatchlistApiError,
  type Watchlist,
  type WatchlistApi,
  type WatchlistSummary,
} from "../client/src/watchlists/watchlists-api.ts";
import { WatchlistsController } from "../client/src/watchlists/watchlists-controller.ts";
import { WatchlistsPage } from "../client/src/watchlists/watchlists-page.tsx";

const firstId = "000000000000000000000001";
const secondId = "000000000000000000000002";
const thirdId = "000000000000000000000003";
const timestamp = "2026-03-01T10:00:00.000Z";

function summary(id = firstId, name = "Research", instrumentCount = 0): WatchlistSummary {
  return { id, name, instrumentCount, createdAt: timestamp, updatedAt: timestamp };
}

function detail(id = firstId, name = "Research", instruments: Watchlist["instruments"] = []): Watchlist {
  return { ...summary(id, name, instruments.length), instruments };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function createMemoryApi(): WatchlistApi {
  let nextId = 10;
  let watchlists: Watchlist[] = [];
  const createId = () => (nextId++).toString(16).padStart(24, "0");
  const list = async () => watchlists.map(({ instruments: _instruments, ...item }) => ({ ...item }));
  const get = async (id: string) => {
    const watchlist = watchlists.find((item) => item.id === id);
    if (!watchlist) throw new WatchlistApiError("watchlist_not_found");
    return watchlist;
  };

  return {
    list,
    get,
    async create(name) {
      if (watchlists.some((item) => item.name.toLowerCase() === name.trim().replace(/\s+/gu, " ").toLowerCase())) {
        throw new WatchlistApiError("duplicate_name");
      }
      const created = detail(createId(), name.trim().replace(/\s+/gu, " "));
      watchlists = [...watchlists, created];
      return created;
    },
    async rename(id, name) {
      if (watchlists.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
        throw new WatchlistApiError("duplicate_name");
      }
      const renamed = { ...(await get(id)), name };
      watchlists = watchlists.map((item) => item.id === id ? renamed : item);
      return renamed;
    },
    async remove(id) {
      watchlists = watchlists.filter((item) => item.id !== id);
    },
    async addInstrument(id, identity) {
      const current = await get(id);
      if (current.instruments.some((item) => item.exchange === identity.exchange && item.symbol === identity.symbol)) {
        throw new WatchlistApiError("duplicate_instrument");
      }
      const instrument = { ...identity, id: createId(), addedAt: timestamp };
      watchlists = watchlists.map((item) => item.id === id
        ? detail(item.id, item.name, [...item.instruments, instrument])
        : item);
      return instrument;
    },
    async removeInstrument(id, identity) {
      const current = await get(id);
      const next = current.instruments.filter((item) => item.exchange !== identity.exchange || item.symbol !== identity.symbol);
      if (next.length === current.instruments.length) throw new WatchlistApiError("instrument_not_found");
      watchlists = watchlists.map((item) => item.id === id ? detail(item.id, item.name, next) : item);
    },
    async reorderWatchlists(ids) {
      watchlists = ids.map((id) => watchlists.find((item) => item.id === id)!).filter(Boolean);
      return list();
    },
    async reorderInstruments(id, ids) {
      const current = await get(id);
      const instruments = ids.map((instrumentId) => current.instruments.find((item) => item.id === instrumentId)!).filter(Boolean);
      const reordered = detail(id, current.name, instruments);
      watchlists = watchlists.map((item) => item.id === id ? reordered : item);
      return reordered;
    },
  };
}

test("watchlist identity parser normalizes symbols and preserves exchange identity", () => {
  assert.deepEqual(normalizeWatchlistIdentity({ exchange: "nse", symbol: " reliance " }), {
    exchange: "NSE",
    symbol: "RELIANCE",
  });
  assert.deepEqual(normalizeWatchlistIdentity({ exchange: "BSE", symbol: "RELIANCE" }), {
    exchange: "BSE",
    symbol: "RELIANCE",
  });
  assert.equal(normalizeWatchlistIdentity({ exchange: "NYSE", symbol: "RELIANCE" }), null);
  assert.equal(normalizeWatchlistIdentity({ exchange: "NSE", symbol: "../private" }), null);
});

test("watchlist response parser accepts different exchanges and rejects duplicate canonical identities", () => {
  const nse = { id: secondId, exchange: "NSE", symbol: "RELIANCE", addedAt: timestamp };
  const bse = { id: thirdId, exchange: "BSE", symbol: "RELIANCE", addedAt: timestamp };
  const valid = { ...summary(firstId, "Research", 2), instruments: [nse, bse] };
  assert.deepEqual(parseWatchlist(valid), valid);
  assert.equal(parseWatchlist({ ...valid, instruments: [nse, { ...bse, exchange: "NSE" }] }), null);
  assert.equal(parseWatchlist({ ...valid, instrumentCount: 1 }), null);
  assert.equal(parseWatchlist({ ...valid, userId: "private-user" }), null);
  assert.equal(parseWatchlist({ ...valid, instruments: [{ ...nse, addedAt: "invalid" }, bse] }), null);
});

test("watchlist API sends cookie credentials and no-store requests without owner identity", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const api = createWatchlistApi(async (input, init) => {
    requestUrl = String(input);
    requestInit = init;
    return jsonResponse({ watchlists: [summary()] });
  });
  assert.deepEqual(await api.list(), [summary()]);
  assert.equal(requestUrl, "/api/watchlists");
  assert.equal(requestInit?.credentials, "include");
  assert.equal(requestInit?.cache, "no-store");
  assert.equal(JSON.stringify(requestInit?.headers).includes("userId"), false);
  assert.equal(requestInit?.body, undefined);
});

test("watchlist API maps duplicate responses and network errors to safe typed failures", async () => {
  const duplicateApi = createWatchlistApi(async () => jsonResponse({ error: "duplicate_instrument" }, 409));
  await assert.rejects(
    duplicateApi.addInstrument(firstId, { exchange: "NSE", symbol: "RELIANCE" }),
    (error: unknown) => error instanceof WatchlistApiError && error.code === "duplicate_instrument",
  );
  const networkApi = createWatchlistApi(async () => { throw new Error("private network details"); });
  await assert.rejects(networkApi.list(), (error: unknown) =>
    error instanceof WatchlistApiError && error.code === "network_error" && !error.message.includes("private"),
  );
});

test("watchlist controller reloads persisted CRUD changes and preserves stable exchange-aware ordering", async () => {
  const api = createMemoryApi();
  const controller = new WatchlistsController(api);
  await controller.load();
  assert.equal(controller.getSnapshot().status, "loaded");
  assert.deepEqual(controller.getSnapshot().watchlists, []);

  await controller.create("Saved stocks");
  const created = controller.getSnapshot();
  assert.equal(created.selected?.name, "Saved stocks");
  assert.equal(created.watchlists.length, 1);
  const id = created.selectedId!;

  await controller.addInstrument(id, { exchange: "NSE", symbol: "RELIANCE" });
  await controller.addInstrument(id, { exchange: "BSE", symbol: "RELIANCE" });
  assert.deepEqual(controller.getSnapshot().selected?.instruments.map((item) => item.exchange), ["NSE", "BSE"]);
  await controller.reorderInstruments(controller.getSnapshot().selected!.instruments[1]!.id, -1);
  assert.deepEqual(controller.getSnapshot().selected?.instruments.map((item) => item.exchange), ["BSE", "NSE"]);

  await controller.addInstrument(id, { exchange: "NSE", symbol: "RELIANCE" });
  assert.match(controller.getSnapshot().error ?? "", /already in this watchlist/);
  await controller.removeInstrument(id, { exchange: "NSE", symbol: "RELIANCE" });
  assert.deepEqual(controller.getSnapshot().selected?.instruments.map((item) => item.exchange), ["BSE"]);

  await controller.rename(id, "Long-term ideas");
  assert.equal(controller.getSnapshot().selected?.name, "Long-term ideas");
  const reloaded = new WatchlistsController(api);
  await reloaded.load();
  assert.equal(reloaded.getSnapshot().selected?.name, "Long-term ideas");
  await controller.remove(id);
  assert.equal(controller.getSnapshot().watchlists.length, 0);
  assert.match(controller.getSnapshot().notice ?? "", /deleted/);
});

test("watchlist controller reports loading failures without discarding safe error states", async () => {
  const api = { ...createMemoryApi(), async list() { throw new WatchlistApiError("unavailable"); } } as WatchlistApi;
  const controller = new WatchlistsController(api);
  await controller.load();
  assert.equal(controller.getSnapshot().status, "error");
  assert.match(controller.getSnapshot().error ?? "", /temporarily unavailable/);
});

test("watchlist controller persists watchlist move-up/down ordering", async () => {
  const controller = new WatchlistsController(createMemoryApi());
  await controller.load();
  await controller.create("First");
  const firstId = controller.getSnapshot().selectedId!;
  await controller.create("Second");
  const secondId = controller.getSnapshot().selectedId!;
  assert.deepEqual(controller.getSnapshot().watchlists.map((item) => item.id), [firstId, secondId]);
  await controller.reorderWatchlists(secondId, -1);
  assert.deepEqual(controller.getSnapshot().watchlists.map((item) => item.id), [secondId, firstId]);
  await controller.select(firstId);
  assert.equal(controller.getSnapshot().selectedId, firstId);
  assert.equal(controller.getSnapshot().selected?.name, "First");
});

test("watchlist page renders loading, empty and exchange-aware persisted content without prices", async () => {
  const originalReact = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { configurable: true, value: React });
  try {
    const loadingController = new WatchlistsController(createMemoryApi());
    const loadingMarkup = renderToStaticMarkup(createElement(WatchlistsPage, { controller: loadingController }));
    assert.match(loadingMarkup, /Loading your watchlists/);

    const emptyController = new WatchlistsController(createMemoryApi());
    await emptyController.load();
    const emptyMarkup = renderToStaticMarkup(createElement(WatchlistsPage, { controller: emptyController }));
    assert.match(emptyMarkup, /No watchlists yet/);

    const api = createMemoryApi();
    const controller = new WatchlistsController(api);
    await controller.load();
    await controller.create("Saved stocks");
    await controller.addInstrument(controller.getSnapshot().selectedId!, { exchange: "BSE", symbol: "500325" });
    const contentMarkup = renderToStaticMarkup(createElement(WatchlistsPage, { controller }));
    assert.match(contentMarkup, /500325/);
    assert.match(contentMarkup, />BSE</);
    assert.doesNotMatch(contentMarkup, /₹|price change|live price/i);
  } finally {
    if (originalReact) Object.defineProperty(globalThis, "React", originalReact);
    else Reflect.deleteProperty(globalThis, "React");
  }
});
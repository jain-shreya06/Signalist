import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { Request, RequestHandler, Response } from "express";
import { createWatchlistRouteHandlers } from "../server/src/routes/watchlist.route.ts";
import { createWatchlistService } from "../server/src/services/watchlist.service.ts";
import { createApp } from "../server/src/app.ts";
import { createWatchlistFixture } from "./helpers/watchlist-fixture.ts";

type FakeResponse = {
  headers: Record<string, string>;
  statusCode: number;
  body: unknown;
  headersSent: boolean;
  setHeader(name: string, value: string): FakeResponse;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

function createRouteFixture(session: { user: { id: string } } | null = { user: { id: "verified-user" } }) {
  const fixture = createWatchlistFixture();
  const service = createWatchlistService(fixture.repository, () => new Date("2026-03-01T10:00:00.000Z"));
  const handlers = createWatchlistRouteHandlers({
    getSession: async () => session,
    watchlistService: service,
  });
  return { fixture, service, handlers };
}

async function invoke(
  handler: RequestHandler,
  input: { params?: Record<string, string>; body?: unknown } = {},
): Promise<FakeResponse> {
  const response: FakeResponse = {
    headers: {},
    statusCode: 200,
    body: undefined,
    headersSent: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.headersSent = true; return this; },
  };
  const request = {
    headers: { cookie: "better-auth.session_token=opaque-cookie" },
    params: input.params ?? {},
    body: input.body,
  } as unknown as Request;
  await handler(request, response as unknown as Response, () => undefined);
  return response;
}

test("watchlist route rejects unauthenticated access and does not expose internal failures", async () => {
  const { handlers } = createRouteFixture(null);
  for (const handler of Object.values(handlers)) {
    const response = await invoke(handler, {
      params: { watchlistId: "000000000000000000000001" },
      body: { name: "Private", exchange: "NSE", symbol: "RELIANCE", watchlistIds: [], instrumentIds: [] },
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.body, { error: "unauthorized" });
    assert.equal(response.headers["cache-control"], "no-store");
  }
});

test("watchlist routes derive ownership from session and reject forged owner fields", async () => {
  const { fixture, handlers } = createRouteFixture();
  const forged = await invoke(handlers.create, { body: { name: "Attacker list", userId: "another-user" } });
  assert.equal(forged.statusCode, 400);
  assert.deepEqual(forged.body, { error: "invalid_request" });
  assert.equal(fixture.records.has("another-user"), false);

  const created = await invoke(handlers.create, { body: { name: "  Main   board " } });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers["cache-control"], "no-store");
  const responseBody = created.body as { watchlist: Record<string, unknown> };
  assert.equal(responseBody.watchlist.name, "Main board");
  assert.equal("userId" in responseBody.watchlist, false);
  assert.equal(fixture.records.has("verified-user"), true);
  assert.equal(fixture.records.has("another-user"), false);
});

test("watchlist details and mutation routes return not-found across owners", async () => {
  const { fixture, service } = createRouteFixture();
  const handlers = createWatchlistRouteHandlers({
    getSession: async () => ({ user: { id: "another-user" } }),
    watchlistService: service,
  });
  const created = await service.create("verified-user", "Private");
  assert.equal(created.success, true);
  if (!created.success) return;
  const params = { watchlistId: created.value.id };

  for (const response of [
    await invoke(handlers.get, { params }),
    await invoke(handlers.rename, { params, body: { name: "Changed" } }),
    await invoke(handlers.remove, { params }),
    await invoke(handlers.addInstrument, { params, body: { exchange: "NSE", symbol: "RELIANCE" } }),
    await invoke(handlers.removeInstrument, { params, body: { exchange: "NSE", symbol: "RELIANCE" } }),
    await invoke(handlers.reorderInstruments, { params, body: { instrumentIds: [] } }),
  ]) {
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.body, { error: "watchlist_not_found" });
  }
  const foreignWatchlistOrder = await invoke(handlers.reorderWatchlists, { body: { watchlistIds: [created.value.id] } });
  assert.equal(foreignWatchlistOrder.statusCode, 400);
  assert.deepEqual(foreignWatchlistOrder.body, { error: "invalid_order" });
  assert.deepEqual(fixture.records.get("another-user")?.watchlists, []);
  assert.equal(fixture.records.get("verified-user")?.watchlists[0]?.id, created.value.id);
});

test("watchlist routes normalize and persist exchange-aware instruments with safe duplicate errors", async () => {
  const { service, handlers } = createRouteFixture();
  const created = await service.create("verified-user", "Equities");
  assert.equal(created.success, true);
  if (!created.success) return;
  const params = { watchlistId: created.value.id };
  const added = await invoke(handlers.addInstrument, { params, body: { exchange: "nse", symbol: " reliance " } });
  assert.equal(added.statusCode, 201);
  const addedInstrument = (added.body as { instrument: Record<string, unknown> }).instrument;
  assert.match(addedInstrument.id as string, /^[a-f\d]{24}$/i);
  assert.deepEqual({ ...addedInstrument, id: "generated-id" }, {
    id: "generated-id",
    exchange: "NSE",
    symbol: "RELIANCE",
    addedAt: "2026-03-01T10:00:00.000Z",
  });
  const duplicate = await invoke(handlers.addInstrument, { params, body: { exchange: "NSE", symbol: "RELIANCE" } });
  assert.equal(duplicate.statusCode, 409);
  assert.deepEqual(duplicate.body, { error: "duplicate_instrument" });
  assert.doesNotMatch(JSON.stringify(duplicate.body), /mongodb|credential|stack/i);
});

test("mounted Express app registers authenticated no-store watchlist endpoints", async () => {
  const { service } = createRouteFixture();
  const app = createApp({
    getWatchlistSession: async () => ({ user: { id: "verified-user" } }),
    watchlistService: service,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/watchlists`, {
      headers: { cookie: "session=fixture" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { watchlists: [] });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
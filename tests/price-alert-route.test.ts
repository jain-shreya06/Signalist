import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { Request, RequestHandler, Response } from "express";
import { createApp } from "../server/src/app.ts";
import { createPriceAlertRouteHandlers } from "../server/src/routes/price-alert.route.ts";
import { createPriceAlertFixture, ALERT_ID } from "./helpers/price-alert-fixture.ts";

type FakeResponse = {
  headers: Record<string, string>;
  statusCode: number;
  body: unknown;
  headersSent: boolean;
  setHeader(name: string, value: string): FakeResponse;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

function routeFixture(userId: string | null = "user-a") {
  const fixture = createPriceAlertFixture();
  const handlers = createPriceAlertRouteHandlers({
    getSession: async () => userId ? { user: { id: userId } } : null,
    priceAlertService: fixture.service,
  });
  return { fixture, handlers };
}

async function invoke(
  handler: RequestHandler,
  input: { params?: Record<string, string>; body?: unknown; query?: Record<string, string>; idempotencyKey?: string } = {},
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
    headers: { "idempotency-key": input.idempotencyKey },
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body,
  } as unknown as Request;
  await handler(request, response as unknown as Response, () => undefined);
  return response;
}

const input = { exchange: "NSE", symbol: "RELIANCE", condition: "ABOVE", thresholdPaise: 250_000 };

test("price alert routes require a verified session and return safe no-store errors", async () => {
  const { handlers } = routeFixture(null);
  for (const handler of Object.values(handlers)) {
    const response = await invoke(handler, {
      params: { alertId: ALERT_ID },
      body: input,
      idempotencyKey: "price-alert-route-0001",
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.body, { error: "unauthorized" });
    assert.equal(response.headers["cache-control"], "no-store");
  }
});

test("alert creation derives owner from session, rejects forged ownership, and supports idempotent replay", async () => {
  const { fixture, handlers } = routeFixture();
  const forged = await invoke(handlers.create, {
    body: { ...input, userId: "user-b" },
    idempotencyKey: "price-alert-route-0001",
  });
  assert.equal(forged.statusCode, 400);
  assert.equal((forged.body as { error: string }).error, "invalid_request");
  assert.equal(fixture.records.size, 0);

  const created = await invoke(handlers.create, { body: input, idempotencyKey: "price-alert-route-0001" });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers["cache-control"], "no-store");
  const publicAlert = (created.body as { alert: Record<string, unknown> }).alert;
  assert.equal(publicAlert.instrumentKey, "NSE:RELIANCE");
  assert.equal(publicAlert.status, "ACTIVE");
  assert.equal(publicAlert.triggeredAt, null);
  assert.equal("userId" in publicAlert, false);

  const fetched = await invoke(handlers.get, { params: { alertId: String(publicAlert.id) } });
  assert.equal(fetched.statusCode, 200);
  assert.equal((fetched.body as { alert: Record<string, unknown> }).alert.id, publicAlert.id);

  const replay = await invoke(handlers.create, { body: input, idempotencyKey: "price-alert-route-0001" });
  assert.equal(replay.statusCode, 200);
  assert.equal((replay.body as { replayed: boolean }).replayed, true);
  assert.equal(fixture.records.size, 1);
});

test("alert reads and every mutation return not-found for a foreign owner's record", async () => {
  const ownerA = routeFixture("user-a");
  const created = await ownerA.fixture.service.create("user-a", input, "price-alert-route-0002");
  assert.equal(created.kind, "created");
  if (created.kind !== "created") return;
  const ownerBHandlers = createPriceAlertRouteHandlers({
    getSession: async () => ({ user: { id: "user-b" } }),
    priceAlertService: ownerA.fixture.service,
  });
  const params = { alertId: created.alert.id };
  const responses = await Promise.all([
    invoke(ownerBHandlers.get, { params }),
    invoke(ownerBHandlers.update, { params, body: { ...input, thresholdPaise: 260_000 } }),
    invoke(ownerBHandlers.disable, { params }),
    invoke(ownerBHandlers.enable, { params }),
    invoke(ownerBHandlers.cancel, { params }),
  ]);
  for (const response of responses) {
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.body, { error: "price_alert_not_found" });
  }
  assert.equal(ownerA.fixture.records.get(created.alert.id)?.status, "ACTIVE");
});

test("mounted authenticated Express API serves owner alert lists and configuration changes", async () => {
  const fixture = createPriceAlertFixture();
  const app = createApp({
    getOrderSession: async () => ({ user: { id: "user-a" } }),
    priceAlertService: fixture.service,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const root = `http://127.0.0.1:${address.port}/api/price-alerts`;
    const createdResponse = await fetch(root, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": "price-alert-http-0001" },
      body: JSON.stringify(input),
    });
    assert.equal(createdResponse.status, 201);
    const createdPayload = await createdResponse.json() as { alert: { id: string } };
    const listResponse = await fetch(root);
    assert.equal(listResponse.status, 200);
    assert.equal(listResponse.headers.get("cache-control"), "no-store");
    const listPayload = await listResponse.json() as { alerts: unknown[]; pagination: { totalItems: number } };
    assert.equal(listPayload.pagination.totalItems, 1);
    assert.equal(listPayload.alerts.length, 1);
    const changeResponse = await fetch(`${root}/${createdPayload.alert.id}/disable`, { method: "POST" });
    assert.equal(changeResponse.status, 200);
    assert.equal(fixture.records.get(createdPayload.alert.id)?.status, "DISABLED");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

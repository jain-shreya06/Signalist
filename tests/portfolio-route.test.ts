import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import type { Request, Response } from "express";
import { Portfolio, type PortfolioDocument } from "../server/src/models/portfolio.model.ts";
import {
  createGetPortfolioHandler,
  createGetPortfolioPositionsHandler,
} from "../server/src/routes/portfolio.route.ts";

type FakeResponse = {
  headers: Record<string, string>;
  statusCode: number;
  body: unknown;
  setHeader(name: string, value: string): FakeResponse;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
};

function makePortfolio(): PortfolioDocument {
  return new Portfolio({
    userId: "verified-user-1",
    availableCashPaise: 100_000_000,
    reservedCashPaise: 25_000,
    lastResetAt: null,
    createdAt: new Date("2025-01-02T03:04:05.000Z"),
    updatedAt: new Date("2025-02-03T04:05:06.000Z"),
  });
}

async function invokeHandler(
  handler: ReturnType<typeof createGetPortfolioHandler>,
  input: { query?: unknown; body?: unknown } = {},
): Promise<FakeResponse> {
  const response: FakeResponse = {
    headers: {},
    statusCode: 200,
    body: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const request = {
    headers: { cookie: "better-auth.session_token=opaque-cookie" },
    query: input.query,
    body: input.body,
  } as unknown as Request;

  await handler(request, response as unknown as Response, () => undefined);
  return response;
}

test("unauthenticated portfolio request returns a safe 401 with no-store", async () => {
  let initializationCalled = false;
  const handler = createGetPortfolioHandler({
    isDatabaseConnected: () => true,
    getSession: async () => null,
    initializePortfolio: async () => { initializationCalled = true; return makePortfolio(); },
  });

  const response = await invokeHandler(handler);
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.body, { error: "unauthorized" });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(initializationCalled, false);
});

test("holdings are scoped to the verified session and expose only authoritative position fields", async () => {
  let queriedUserId = "";
  const handler = createGetPortfolioPositionsHandler({
    isDatabaseConnected: () => true,
    getSession: async () => ({ user: { id: "verified-user-1" } }),
    listPositions: async (userId) => {
      queriedUserId = userId;
      return [{
        userId,
        exchange: "NSE",
        symbol: "RELIANCE",
        quantity: 5,
        reservedQuantity: 2,
        costBasisPaise: 123_456,
      }];
    },
  });

  const response = await invokeHandler(handler, { query: { userId: "attacker-query-id" } });

  assert.equal(queriedUserId, "verified-user-1");
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    positions: [{
      exchange: "NSE",
      symbol: "RELIANCE",
      quantity: 5,
      reservedQuantity: 2,
      costBasisPaise: 123_456,
    }],
  });
  assert.equal(response.headers["cache-control"], "no-store");
});

test("authenticated request initializes and returns only the verified session user's portfolio", async () => {
  let initializedUserId = "";
  const handler = createGetPortfolioHandler({
    isDatabaseConnected: () => true,
    getSession: async () => ({ user: { id: "verified-user-1" } }),
    initializePortfolio: async (userId) => { initializedUserId = userId; return makePortfolio(); },
  });

  const response = await invokeHandler(handler, {
    query: { userId: "attacker-query-id" },
    body: { userId: "attacker-body-id" },
  });

  assert.equal(initializedUserId, "verified-user-1");
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.body, {
    availableCashPaise: 100_000_000,
    reservedCashPaise: 25_000,
    lastResetAt: null,
    createdAt: new Date("2025-01-02T03:04:05.000Z"),
    updatedAt: new Date("2025-02-03T04:05:06.000Z"),
  });
  assert.equal("userId" in (response.body as Record<string, unknown>), false);
  assert.equal("_id" in (response.body as Record<string, unknown>), false);
  assert.equal("__v" in (response.body as Record<string, unknown>), false);
});

test("mounted portfolio handler serializes dates as ISO strings", async () => {
  const app = express();
  app.get("/api/portfolio", createGetPortfolioHandler({
    isDatabaseConnected: () => true,
    getSession: async () => ({ user: { id: "verified-user-1" } }),
    initializePortfolio: async () => makePortfolio(),
  }));

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/portfolio`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
    assert.deepEqual(await response.json(), {
      availableCashPaise: 100_000_000,
      reservedCashPaise: 25_000,
      lastResetAt: null,
      createdAt: "2025-01-02T03:04:05.000Z",
      updatedAt: "2025-02-03T04:05:06.000Z",
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("database unavailable returns a safe no-store server response without session lookup", async () => {
  let sessionLookupCalled = false;
  const handler = createGetPortfolioHandler({
    isDatabaseConnected: () => false,
    getSession: async () => { sessionLookupCalled = true; return null; },
    initializePortfolio: async () => makePortfolio(),
  });

  const response = await invokeHandler(handler);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: "portfolio_unavailable" });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(sessionLookupCalled, false);
});

test("portfolio initialization failure returns a safe no-store server response", async () => {
  const handler = createGetPortfolioHandler({
    isDatabaseConnected: () => true,
    getSession: async () => ({ user: { id: "verified-user-1" } }),
    initializePortfolio: async () => { throw new Error("private database details"); },
  });

  const response = await invokeHandler(handler);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: "portfolio_unavailable" });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.doesNotMatch(JSON.stringify(response.body), /private database details/);
});

test("session verification failure is handled without exposing internal details", async () => {
  const handler = createGetPortfolioHandler({
    isDatabaseConnected: () => true,
    getSession: async () => { throw new Error("private auth details"); },
    initializePortfolio: async () => makePortfolio(),
  });

  const response = await invokeHandler(handler);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: "portfolio_unavailable" });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.doesNotMatch(JSON.stringify(response.body), /private auth details/);
});

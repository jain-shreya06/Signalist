import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type Server,
} from "node:http";
import test from "node:test";
import mongoose from "mongoose";
import { app } from "../../server/src/app.ts";
import { getAuth } from "../../server/src/auth.ts";
import { Portfolio } from "../../server/src/models/portfolio.model.ts";
import {
  connectToTestDatabase,
  disconnectFromTestDatabase,
  prepareTestDatabase,
  TEST_DATABASE_NAME,
} from "../../server/src/test-database.ts";

const STARTING_CASH_PAISE = 100_000_000;

type AuthContext = Awaited<Awaited<ReturnType<typeof getAuth>>["$context"]>;

type HttpResult = {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: unknown;
};

type HttpRequestOptions = {
  method: "GET" | "POST";
  origin: string;
  cookie?: string;
  body?: Record<string, string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readUserId(body: unknown): string {
  if (!isRecord(body) || !isRecord(body.user) || typeof body.user.id !== "string") {
    throw new Error("Better Auth sign-up did not return a user ID.");
  }
  return body.user.id;
}

function cookieHeader(headers: IncomingHttpHeaders): string {
  const setCookies = headers["set-cookie"];
  if (!setCookies || setCookies.length === 0) {
    throw new Error("Better Auth sign-up did not set a session cookie.");
  }
  return setCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");
}

function requestJson(
  server: Server,
  path: string,
  options: HttpRequestOptions,
): Promise<HttpResult> {
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const requestBody = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: OutgoingHttpHeaders = { origin: options.origin };
  if (options.cookie) headers.cookie = options.cookie;
  if (requestBody !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(requestBody);
  }

  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port: address.port,
      path,
      method: options.method,
      headers,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            body: text.length === 0 ? null : JSON.parse(text),
          });
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on("error", reject);
    if (requestBody !== undefined) request.write(requestBody);
    request.end();
  });
}

function responseRecord(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw new Error("Portfolio endpoint returned an invalid response.");
  return body;
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

test("real HTTP portfolio requests use Better Auth session identity", async () => {
  const runId = randomUUID();
  const unauthenticatedUserId = `task-7e-phase-b-${runId}-unauthenticated`;
  const userAEmail = `task-7e-phase-b-${runId}-a@example.invalid`;
  const userBEmail = `task-7e-phase-b-${runId}-b@example.invalid`;
  const userAPassword = randomBytes(24).toString("base64url");
  const userBPassword = randomBytes(24).toString("base64url");
  const candidateEmails: string[] = [];
  const testUserIds = new Set<string>();
  const ownsTestConnection = mongoose.connection.readyState === 0;
  let database: Awaited<ReturnType<typeof connectToTestDatabase>> | undefined;
  let server: Server | undefined;
  let authContext: AuthContext | undefined;
  let testAuthEnvironmentInstalled = false;
  let testFailure: unknown;
  let hasTestFailure = false;

  try {
    assert.equal(ownsTestConnection, true, "The test requires an unused default Mongoose connection.");
    database = await connectToTestDatabase();
    await prepareTestDatabase();
    assert.equal(database.connection.name, TEST_DATABASE_NAME);

    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseURL = `http://127.0.0.1:${address.port}`;

    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");
    process.env.BETTER_AUTH_URL = baseURL;
    testAuthEnvironmentInstalled = true;
    authContext = await (await getAuth()).$context;

    const unauthenticated = await requestJson(
      server,
      `/api/portfolio?userId=${encodeURIComponent(unauthenticatedUserId)}`,
      { method: "GET", origin: baseURL },
    );
    assert.equal(unauthenticated.statusCode, 401);
    assert.deepEqual(unauthenticated.body, { error: "unauthorized" });
    assert.equal(await Portfolio.findOne({ userId: unauthenticatedUserId }).exec(), null);

    for (const email of [userAEmail, userBEmail]) {
      const existing = await authContext.internalAdapter.findUserByEmail(email);
      if (existing) throw new Error("A generated test account email is already in use.");
    }

    candidateEmails.push(userAEmail, userBEmail);
    const userAResponse = await requestJson(server, "/api/auth/sign-up/email", {
      method: "POST",
      origin: baseURL,
      body: { name: "Task 7E Test User A", email: userAEmail, password: userAPassword },
    });
    assert.equal(userAResponse.statusCode, 200);
    const userAId = readUserId(userAResponse.body);
    testUserIds.add(userAId);
    const userACookie = cookieHeader(userAResponse.headers);

    const userBResponse = await requestJson(server, "/api/auth/sign-up/email", {
      method: "POST",
      origin: baseURL,
      body: { name: "Task 7E Test User B", email: userBEmail, password: userBPassword },
    });
    assert.equal(userBResponse.statusCode, 200);
    const userBId = readUserId(userBResponse.body);
    testUserIds.add(userBId);
    const userBCookie = cookieHeader(userBResponse.headers);
    assert.notEqual(userAId, userBId);

    const userAFirstGet = await requestJson(
      server,
      `/api/portfolio?userId=${encodeURIComponent(userBId)}`,
      { method: "GET", origin: baseURL, cookie: userACookie },
    );
    assert.equal(userAFirstGet.statusCode, 200);
    const userAFirstBody = responseRecord(userAFirstGet.body);
    assert.equal(userAFirstBody.availableCashPaise, STARTING_CASH_PAISE);
    assert.equal(userAFirstBody.reservedCashPaise, 0);
    assert.equal(userAFirstBody.lastResetAt, null);
    assert.equal("userId" in userAFirstBody, false);

    const userAPortfolio = await Portfolio.findOne({ userId: userAId }).exec();
    assert.ok(userAPortfolio);
    const userACreatedAt = userAPortfolio.createdAt.toISOString();
    const userAUpdatedAt = userAPortfolio.updatedAt.toISOString();
    assert.equal(await Portfolio.findOne({ userId: userBId }).exec(), null);

    const unauthenticatedExistingPortfolio = await requestJson(
      server,
      `/api/portfolio?userId=${encodeURIComponent(userAId)}`,
      { method: "GET", origin: baseURL },
    );
    assert.equal(unauthenticatedExistingPortfolio.statusCode, 401);
    assert.deepEqual(unauthenticatedExistingPortfolio.body, { error: "unauthorized" });

    const balanceUpdate = await Portfolio.updateOne(
      { userId: userAId },
      { $set: { availableCashPaise: 73_250_000 } },
      { timestamps: false },
    ).exec();
    assert.equal(balanceUpdate.matchedCount, 1);

    const userARepeatGet = await requestJson(
      server,
      `/api/portfolio?userId=${encodeURIComponent(userBId)}`,
      { method: "GET", origin: baseURL, cookie: userACookie },
    );
    assert.equal(userARepeatGet.statusCode, 200);
    const userARepeatBody = responseRecord(userARepeatGet.body);
    assert.equal(userARepeatBody.availableCashPaise, 73_250_000);
    assert.equal(userARepeatBody.reservedCashPaise, 0);
    assert.equal(userARepeatBody.lastResetAt, null);
    assert.equal(userARepeatBody.createdAt, userACreatedAt);
    assert.equal(userARepeatBody.updatedAt, userAUpdatedAt);

    const userBGet = await requestJson(
      server,
      `/api/portfolio?userId=${encodeURIComponent(userAId)}`,
      { method: "GET", origin: baseURL, cookie: userBCookie },
    );
    assert.equal(userBGet.statusCode, 200);
    const userBBody = responseRecord(userBGet.body);
    assert.equal(userBBody.availableCashPaise, STARTING_CASH_PAISE);
    assert.equal(userBBody.reservedCashPaise, 0);
    assert.equal(userBBody.lastResetAt, null);

    const userBPortfolio = await Portfolio.findOne({ userId: userBId }).exec();
    assert.ok(userBPortfolio);
    assert.equal(userBPortfolio.availableCashPaise, STARTING_CASH_PAISE);
    const userBCreatedAt = userBPortfolio.createdAt.toISOString();
    const userBUpdatedAt = userBPortfolio.updatedAt.toISOString();
    const userAPortfolioAfterBGet = await Portfolio.findOne({ userId: userAId }).exec();
    assert.ok(userAPortfolioAfterBGet);
    assert.equal(userAPortfolioAfterBGet.availableCashPaise, 73_250_000);
    assert.equal(userAPortfolioAfterBGet.createdAt.toISOString(), userACreatedAt);
    assert.equal(userAPortfolioAfterBGet.updatedAt.toISOString(), userAUpdatedAt);

    const userAFinalGet = await requestJson(
      server,
      `/api/portfolio?userId=${encodeURIComponent(userBId)}`,
      { method: "GET", origin: baseURL, cookie: userACookie },
    );
    assert.equal(userAFinalGet.statusCode, 200);
    assert.equal(responseRecord(userAFinalGet.body).availableCashPaise, 73_250_000);
    const userBPortfolioAfterAGet = await Portfolio.findOne({ userId: userBId }).exec();
    assert.ok(userBPortfolioAfterAGet);
    assert.equal(userBPortfolioAfterAGet.createdAt.toISOString(), userBCreatedAt);
    assert.equal(userBPortfolioAfterAGet.updatedAt.toISOString(), userBUpdatedAt);
  } catch (error) {
    hasTestFailure = true;
    testFailure = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];

    if (database && authContext) {
      for (const email of candidateEmails) {
        try {
          const account = await authContext.internalAdapter.findUserByEmail(email);
          if (account) {
            testUserIds.add(account.user.id);
            await authContext.internalAdapter.deleteUser(account.user.id);
          }
        } catch (error) {
          cleanupErrors.push(error);
        }
      }

      if (testUserIds.size > 0) {
        try {
          await Portfolio.deleteMany({ userId: { $in: [...testUserIds] } }).exec();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
    }

    if (server) {
      try {
        await closeServer(server);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    if (ownsTestConnection) {
      try {
        await disconnectFromTestDatabase();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    if (testAuthEnvironmentInstalled) {
      delete process.env.BETTER_AUTH_SECRET;
      delete process.env.BETTER_AUTH_URL;
    }

    if (cleanupErrors.length > 0) {
      const errors = hasTestFailure ? [testFailure, ...cleanupErrors] : cleanupErrors;
      throw new AggregateError(errors, "Portfolio auth integration test or cleanup failed.");
    }
  }
});

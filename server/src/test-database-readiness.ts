import { isIP } from "node:net";
import mongoose from "mongoose";
import { TEST_DATABASE_NAME, validateTestMongoUri } from "./test-database-config.js";

export { TEST_DATABASE_NAME, validateTestMongoUri } from "./test-database-config.js";

const CONNECTION_ERROR_MESSAGE = "Test database connection failed.";
const REQUIRED_TEST_MODE = "SIGNALIST_INTEGRATION_TESTS";

export type TestDatabaseTopology =
  | { kind: "ready"; replicaSetName: string; maxWireVersion: number }
  | { kind: "not_ready"; reason: "not_replica_set" | "not_single_node_local_replica_set" | "logical_sessions_unavailable" | "no_writable_primary" | "wire_version_too_old" | "invalid_topology_response" }
  | { kind: "connection_failed" };

let ownsTestConnection = false;

function requireIntegrationTestMode(): void {
  if (process.env[REQUIRED_TEST_MODE] !== "true") {
    throw new Error("Integration database access requires the explicit integration-test runner.");
  }
}

function isMongoConnectionOpen(): boolean {
  return mongoose.connection.readyState === 1;
}

export function requireTestDatabaseConnection(): NonNullable<typeof mongoose.connection.db> {
  requireIntegrationTestMode();
  const database = mongoose.connection.db;
  if (
    !ownsTestConnection
    || mongoose.connection.readyState !== 1
    || mongoose.connection.name !== TEST_DATABASE_NAME
    || !database
  ) {
    throw new Error("A validated integration-test database connection is required.");
  }
  return database;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLocalReplicaMember(address: unknown): boolean {
  if (typeof address !== "string") return false;
  let hostname: string;
  if (address.startsWith("[")) {
    const closingBracket = address.indexOf("]");
    if (closingBracket < 0 || address[closingBracket + 1] !== ":") return false;
    hostname = address.slice(1, closingBracket).toLowerCase();
  } else {
    const separator = address.lastIndexOf(":");
    if (separator <= 0) return false;
    hostname = address.slice(0, separator).toLowerCase();
  }

  if (hostname === "localhost") return true;
  const ipVersion = isIP(hostname);
  if (ipVersion === 4) return hostname.split(".", 1)[0] === "127";
  return ipVersion === 6 && hostname === "::1";
}

export function classifyTestDatabaseTopology(value: unknown): TestDatabaseTopology {
  if (!isRecord(value)) return { kind: "not_ready", reason: "invalid_topology_response" };

  if (typeof value.setName !== "string" || value.setName.trim().length === 0) {
    return { kind: "not_ready", reason: "not_replica_set" };
  }
  if (
    !Array.isArray(value.hosts)
    || value.hosts.length !== 1
    || value.hosts[0] !== value.me
    || !isLocalReplicaMember(value.me)
  ) {
    return { kind: "not_ready", reason: "not_single_node_local_replica_set" };
  }
  if (typeof value.logicalSessionTimeoutMinutes !== "number" || value.logicalSessionTimeoutMinutes <= 0) {
    return { kind: "not_ready", reason: "logical_sessions_unavailable" };
  }
  if (value.isWritablePrimary !== true && value.ismaster !== true) {
    return { kind: "not_ready", reason: "no_writable_primary" };
  }
  if (typeof value.maxWireVersion !== "number" || value.maxWireVersion < 7) {
    return { kind: "not_ready", reason: "wire_version_too_old" };
  }

  return {
    kind: "ready",
    replicaSetName: value.setName,
    maxWireVersion: value.maxWireVersion,
  };
}

export async function connectToTestDatabase(): Promise<typeof mongoose> {
  requireIntegrationTestMode();
  const uri = validateTestMongoUri(process.env.MONGODB_TEST_URI);
  if (mongoose.connection.readyState !== 0) {
    throw new Error("Test database connection refused because the default Mongoose connection is already in use.");
  }

  try {
    const connection = await mongoose.connect(uri, {
      dbName: TEST_DATABASE_NAME,
      bufferCommands: false,
    });
    if (isMongoConnectionOpen()) {
      if (mongoose.connection.name !== TEST_DATABASE_NAME) throw new Error();
      ownsTestConnection = true;
    }
    return connection;
  } catch {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => undefined);
    ownsTestConnection = false;
    throw new Error(CONNECTION_ERROR_MESSAGE);
  }
}

export async function inspectTestDatabaseTopology(): Promise<TestDatabaseTopology> {
  try {
    const database = requireTestDatabaseConnection();
    const reply = await database.admin().command({ hello: 1 });
    return classifyTestDatabaseTopology(reply);
  } catch {
    return { kind: "connection_failed" };
  }
}

export async function disconnectFromTestDatabase(): Promise<void> {
  if (!ownsTestConnection) return;
  requireTestDatabaseConnection();
  await mongoose.disconnect();
  ownsTestConnection = false;
}
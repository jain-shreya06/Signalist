import { OrderIdempotencyRecordModel } from "./models/order-idempotency.model.js";
import { Order } from "./models/order.model.js";
import { Portfolio } from "./models/portfolio.model.js";
import { Position } from "./models/position.model.js";
import { Trade } from "./models/trade.model.js";
import {
  inspectTestDatabaseTopology,
  requireTestDatabaseConnection,
} from "./test-database-readiness.js";

const TRADING_MODELS = [Portfolio, Order, Trade, Position, OrderIdempotencyRecordModel];

export { TEST_DATABASE_NAME, validateTestMongoUri } from "./test-database-config.js";
export {
  classifyTestDatabaseTopology,
  connectToTestDatabase,
  disconnectFromTestDatabase,
  inspectTestDatabaseTopology,
} from "./test-database-readiness.js";
export type { TestDatabaseTopology } from "./test-database-readiness.js";

/** Prepare only the declared trading indexes in the validated test database; never drops or syncs indexes. */
export async function prepareTestDatabase(): Promise<void> {
  requireTestDatabaseConnection();
  await Promise.all(TRADING_MODELS.map((model) => model.createIndexes()));
}

/** Destructively clears only the explicitly connected signalist_test database and recreates declared indexes. */
export async function resetTestDatabase(): Promise<void> {
  const database = requireTestDatabaseConnection();
  const topology = await inspectTestDatabaseTopology();
  if (topology.kind !== "ready") {
    throw new Error("Database reset requires a transaction-ready local integration replica set.");
  }
  await database.dropDatabase();
  await prepareTestDatabase();
}

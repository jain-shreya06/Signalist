import { OrderIdempotencyRecordModel } from "./models/order-idempotency.model.js";
import { Order } from "./models/order.model.js";
import { Portfolio } from "./models/portfolio.model.js";
import { Position } from "./models/position.model.js";
import { Trade } from "./models/trade.model.js";
import { requireTestDatabaseConnection } from "./test-database-readiness.js";

const TRADING_MODELS = [Portfolio, Order, Trade, Position, OrderIdempotencyRecordModel];

export {
  ATLAS_TEST_OPT_IN,
  TEST_DATABASE_NAME,
  validateTestMongoUri,
} from "./test-database-config.js";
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

/** Database-wide resets are disabled; integration fixtures must use run-scoped cleanup only. */
export async function resetTestDatabase(): Promise<void> {
  requireTestDatabaseConnection();
  throw new Error("Database-wide test resets are disabled; use cleanup scoped to current-run identifiers.");
}

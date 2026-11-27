import mongoose, { type ClientSession } from "mongoose";
import { isDatabaseConnected } from "../database.js";

export type MongoTransactionErrorCode =
  | "transaction_unsupported"
  | "transaction_unavailable"
  | "transaction_aborted"
  | "transaction_commit_failed"
  | "transaction_commit_unknown";

const ERROR_MESSAGES: Record<MongoTransactionErrorCode, string> = {
  transaction_unsupported: "MongoDB transactions are not enabled or supported.",
  transaction_unavailable: "MongoDB transaction infrastructure is unavailable.",
  transaction_aborted: "The MongoDB transaction was aborted.",
  transaction_commit_failed: "The MongoDB transaction could not be confirmed as committed.",
  transaction_commit_unknown: "The MongoDB transaction commit outcome is unknown; reconcile its persistent record.",
};

export class MongoTransactionError extends Error {
  readonly code: MongoTransactionErrorCode;

  constructor(code: MongoTransactionErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "MongoTransactionError";
    this.code = code;
  }
}

export type MongoTransactionTopology = Readonly<{
  kind: "replica_set" | "sharded" | "standalone" | "unknown";
  supportsLogicalSessions: boolean;
  maxWireVersion: number;
  writablePrimary: boolean;
}>;

type TransactionDependencies = {
  transactionsExplicitlyEnabled: () => boolean;
  isConnected: () => boolean;
  inspectTopology: () => Promise<MongoTransactionTopology>;
  startSession: () => Promise<ClientSession>;
};

function supportsTransactions(topology: MongoTransactionTopology): boolean {
  if (!topology.supportsLogicalSessions || !topology.writablePrimary) return false;
  if (topology.kind === "replica_set") return topology.maxWireVersion >= 7;
  if (topology.kind === "sharded") return topology.maxWireVersion >= 8;
  return false;
}

function hasErrorLabel(error: unknown, label: string): boolean {
  if (typeof error !== "object" || error === null || !("hasErrorLabel" in error)) return false;
  const labelChecker = error.hasErrorLabel;
  if (typeof labelChecker !== "function") return false;
  try {
    return labelChecker.call(error, label) === true;
  } catch {
    return false;
  }
}

function hasUnsupportedTransactionCode(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as { code?: unknown; codeName?: unknown };
  return value.code === 20 || value.codeName === "IllegalOperation";
}

function readTopologyReply(value: Record<string, unknown>): MongoTransactionTopology {
  const kind = value.msg === "isdbgrid"
    ? "sharded"
    : typeof value.setName === "string"
      ? "replica_set"
      : "standalone";
  return {
    kind,
    supportsLogicalSessions:
      typeof value.logicalSessionTimeoutMinutes === "number" && value.logicalSessionTimeoutMinutes > 0,
    maxWireVersion: typeof value.maxWireVersion === "number" ? value.maxWireVersion : 0,
    writablePrimary: value.isWritablePrimary === true || value.ismaster === true,
  };
}

const defaultDependencies: TransactionDependencies = {
  transactionsExplicitlyEnabled: () => process.env.MONGODB_TRANSACTIONS_ENABLED === "true",
  isConnected: isDatabaseConnected,
  async inspectTopology() {
    const database = mongoose.connection.db;
    if (!database) throw new Error("Database connection is unavailable.");
    const reply = await database.admin().command({ hello: 1 });
    return readTopologyReply(reply as Record<string, unknown>);
  },
  startSession: () => mongoose.connection.startSession(),
};

/**
 * Runs only database work in a MongoDB transaction. The callback may be retried by the
 * MongoDB driver, so it must have no external side effects and every operation must use
 * the provided ClientSession explicitly.
 */
export function createMongoTransactionBoundary(dependencies: TransactionDependencies) {
  return async function withMongoTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
  ): Promise<T> {
    if (!dependencies.transactionsExplicitlyEnabled()) {
      throw new MongoTransactionError("transaction_unsupported");
    }
    if (!dependencies.isConnected()) throw new MongoTransactionError("transaction_unavailable");

    let topology: MongoTransactionTopology;
    try {
      topology = await dependencies.inspectTopology();
    } catch {
      throw new MongoTransactionError("transaction_unavailable");
    }
    if (!supportsTransactions(topology)) {
      throw new MongoTransactionError("transaction_unsupported");
    }

    let session: ClientSession;
    try {
      session = await dependencies.startSession();
    } catch {
      throw new MongoTransactionError("transaction_unavailable");
    }

    let callbackStarted = false;
    let callbackFailed = false;
    let callbackFailure: unknown;
    try {
      return await session.withTransaction(async (activeSession) => {
        callbackStarted = true;
        try {
          return await work(activeSession);
        } catch (error) {
          callbackFailed = true;
          callbackFailure = error;
          throw error;
        }
      }, {
        readPreference: "primary",
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
      }) as T;
    } catch (error) {
      if (hasErrorLabel(error, "UnknownTransactionCommitResult")) {
        throw new MongoTransactionError("transaction_commit_unknown");
      }
      if (callbackFailed && callbackFailure === error) {
        throw new MongoTransactionError("transaction_aborted");
      }
      if (hasUnsupportedTransactionCode(error)) {
        throw new MongoTransactionError("transaction_unsupported");
      }
      if (callbackStarted) throw new MongoTransactionError("transaction_commit_failed");
      throw new MongoTransactionError("transaction_unavailable");
    } finally {
      await session.endSession().catch(() => undefined);
    }
  };
}

export const withMongoTransaction = createMongoTransactionBoundary(defaultDependencies);
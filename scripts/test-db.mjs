import {
  connectToTestDatabase,
  disconnectFromTestDatabase,
  getTestMongoTarget,
  inspectTestDatabaseTopology,
  TEST_DATABASE_NAME,
  validateTestMongoUri,
} from '../server/src/test-database-readiness.ts';

async function main() {
  process.env.SIGNALIST_INTEGRATION_TESTS = 'true';
  let target;
  try {
    validateTestMongoUri(process.env.MONGODB_TEST_URI);
    target = getTestMongoTarget(process.env.MONGODB_TEST_URI);
  } catch {
    console.error('WRONG OR UNVERIFIED TARGET: MONGODB_TEST_URI must identify signalist_test; Atlas requires explicit opt-in.');
    return 1;
  }

  try {
    const startedAt = Date.now();
    await connectToTestDatabase();
    const topology = await inspectTestDatabaseTopology();
    if (topology.kind === 'connection_failed') {
      console.error('CONNECTION FAILED: MongoDB could not provide a topology response.');
      return 1;
    }
    if (topology.kind === 'not_ready') {
      console.error(`TOPOLOGY NOT SUITABLE: ${topology.reason}. A transaction-capable MongoDB topology is required.`);
      return 1;
    }
    const elapsed = Date.now() - startedAt;
    const topologyLabel = "replicaSetName" in topology
      ? `replicaSet="${topology.replicaSetName}"`
      : `topology="${topology.topology}"`;
    console.log(`READY: ${target} integration database [db="${TEST_DATABASE_NAME}", ${topologyLabel}, maxWireVersion=${topology.maxWireVersion}, time=${elapsed}ms]`);
    return 0;
  } catch {
    console.error('CONNECTION FAILED: Unable to connect to the validated integration test database.');
    return 1;
  } finally {
    try {
      await disconnectFromTestDatabase();
    } catch {
      console.warn('MongoDB connection cleanup failed.');
    }
  }
}

main().then((status) => {
  process.exitCode = status;
});

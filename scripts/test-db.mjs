import {
  connectToTestDatabase,
  disconnectFromTestDatabase,
  inspectTestDatabaseTopology,
  TEST_DATABASE_NAME,
  validateTestMongoUri,
} from '../server/src/test-database-readiness.ts';

async function main() {
  process.env.SIGNALIST_INTEGRATION_TESTS = 'true';
  try {
    validateTestMongoUri(process.env.MONGODB_TEST_URI);
  } catch {
    console.error('WRONG OR UNVERIFIED TARGET: MONGODB_TEST_URI must identify the local signalist_test database.');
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
      console.error(`TOPOLOGY NOT SUITABLE: ${topology.reason}. A transaction-capable replica set is required.`);
      return 1;
    }
    const elapsed = Date.now() - startedAt;
    console.log(`READY: local integration database [db="${TEST_DATABASE_NAME}", replicaSet="${topology.replicaSetName}", maxWireVersion=${topology.maxWireVersion}, time=${elapsed}ms]`);
    return 0;
  } catch {
    console.error('CONNECTION FAILED: Unable to connect to the validated local integration database.');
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

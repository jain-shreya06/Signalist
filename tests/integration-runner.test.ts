import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  makeIntegrationChildEnvironment,
  parseIntegrationManifest,
  REQUIRED_SUPPORT_FILES,
  runIntegrationTests,
} from "../scripts/run-integration-tests.mjs";
import { ATLAS_TEST_OPT_IN } from "../server/src/test-database.ts";

const VALID_URI = "mongodb://test-user:test-password@127.0.0.1:27017/signalist_test?retryWrites=true";
const VALID_ATLAS_URI = "mongodb+srv://atlas-user:atlas%40password@cluster0.example.mongodb.net/signalist_test?retryWrites=true&w=majority";
const TEST_PATH = "tests/integration/portfolio.integration.test.ts";
const FIXTURE_FILES = new Map([
  ["scripts/test-db.mjs", "export const fixtureReadiness = true;\n"],
  ["server/src/test-database-config.ts", "export const fixtureConfig = true;\n"],
  ["server/src/test-database-readiness.ts", "export const fixtureReadinessHelper = true;\n"],
  ["server/src/test-database.ts", "export const fixtureDatabase = true;\n"],
]);
const FIXTURE_TEST = "import test from 'node:test'; test('fixture', () => {});\n";

function sha256(contents: string): string {
  return createHash("sha256").update(contents, "utf8").digest("hex");
}

function makeManifest(testEntries: Array<{ path: string; sha256: string }>) {
  return {
    version: 1,
    tests: testEntries,
    supportFiles: REQUIRED_SUPPORT_FILES.map((path) => ({
      path,
      sha256: sha256(FIXTURE_FILES.get(path)!),
    })),
  };
}

async function makeProject(t: import("node:test").TestContext, options: { includeManifest?: boolean; includeTest?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "signalist-runner-fixture-"));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const testDirectory = join(root, "tests", "integration");
  await mkdir(testDirectory, { recursive: true });
  for (const [relativePath, contents] of FIXTURE_FILES) {
    const fullPath = join(root, ...relativePath.split("/"));
    await mkdir(join(fullPath, ".."), { recursive: true });
    await writeFile(fullPath, contents, "utf8");
  }

  const testFile = join(root, ...TEST_PATH.split("/"));
  if (options.includeTest !== false) await writeFile(testFile, FIXTURE_TEST, "utf8");

  const testEntry = { path: TEST_PATH, sha256: sha256(FIXTURE_TEST) };
  if (options.includeManifest !== false) {
    await writeFile(
      join(root, "tests", "integration-allowlist.json"),
      JSON.stringify(makeManifest([testEntry])),
      "utf8",
    );
  }
  return { root, testDirectory, testFile, testEntry };
}

async function writeManifest(root: string, manifest: unknown) {
  await writeFile(join(root, "tests", "integration-allowlist.json"), JSON.stringify(manifest), "utf8");
}

test("rejects a missing manifest", async (t) => {
  const fixture = await makeProject(t, { includeManifest: false });
  let executed = false;
  await assert.rejects(
    runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI, execute: () => { executed = true; return 0; } }),
  );
  assert.equal(executed, false);
});

test("rejects malformed JSON", async (t) => {
  const fixture = await makeProject(t);
  await writeFile(join(fixture.root, "tests", "integration-allowlist.json"), "{broken", "utf8");
  await assert.rejects(runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI }), /malformed JSON/);
});

test("empty manifest cannot start any integration test", async (t) => {
  const fixture = await makeProject(t);
  await writeManifest(fixture.root, makeManifest([]));
  let executed = false;
  await assert.rejects(
    runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI, execute: () => { executed = true; return 0; } }),
    /no approved tests/,
  );
  assert.equal(executed, false);
});

test("rejects duplicate paths, absolute paths, and traversal", () => {
  const entry = { path: TEST_PATH, sha256: sha256(FIXTURE_TEST) };
  const validSupport = makeManifest([entry]).supportFiles;
  assert.throws(() => parseIntegrationManifest(JSON.stringify({ version: 1, tests: [entry, entry], supportFiles: validSupport })), /duplicate test path/);
  for (const path of ["C:/outside.test.ts", "/outside.test.ts", "tests/integration/../outside.test.ts", "tests\\integration\\bad.test.ts"]) {
    assert.throws(
      () => parseIntegrationManifest(JSON.stringify({ version: 1, tests: [{ ...entry, path }], supportFiles: validSupport })),
      /unsafe path|path is not allowed/,
    );
  }
});

test("rejects missing support-file approvals", () => {
  const manifest = makeManifest([{ path: TEST_PATH, sha256: sha256(FIXTURE_TEST) }]);
  manifest.supportFiles.pop();
  assert.throws(() => parseIntegrationManifest(JSON.stringify(manifest)), /must approve/);
});

test("rejects an unexpected discovered test file", async (t) => {
  const fixture = await makeProject(t);
  await writeFile(join(fixture.testDirectory, "extra.integration.test.ts"), FIXTURE_TEST, "utf8");
  await assert.rejects(runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI }), /do not exactly match/);
});

test("rejects a manifest entry whose test file is missing", async (t) => {
  const fixture = await makeProject(t, { includeTest: false });
  await assert.rejects(runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI }), /do not exactly match/);
});

test("rejects test and support-file hash mismatches", async (t) => {
  const fixture = await makeProject(t);
  await writeFile(fixture.testFile, `${FIXTURE_TEST}// changed\n`, "utf8");
  await assert.rejects(runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI }), /do not exactly match|SHA-256 mismatch/);

  await writeFile(fixture.testFile, FIXTURE_TEST, "utf8");
  const helperPath = join(fixture.root, "server", "src", "test-database.ts");
  await writeFile(helperPath, "export const changed = true;\n", "utf8");
  await assert.rejects(runIntegrationTests({ projectRoot: fixture.root, testUri: VALID_URI }), /SHA-256 mismatch/);
});

test("rejects missing, blank, malformed, wrong-database, override, and fragment URIs before reading the manifest", async (t) => {
  const missingProject = await mkdtemp(join(tmpdir(), "signalist-no-manifest-"));
  t.after(async () => rm(missingProject, { recursive: true, force: true }));
  for (const testUri of [undefined, "", "  ", "not a MongoDB URI", "mongodb://localhost:27017/signalist_dev", "mongodb://localhost:27017/signalist_test?dbName=other", "mongodb://localhost:27017/signalist_test#fragment"]) {
    await assert.rejects(runIntegrationTests({ projectRoot: missingProject, testUri }), /MONGODB_TEST_URI/);
  }
});

test("does not fall back to MONGODB_URI", async (t) => {
  const fixture = await makeProject(t);
  const previousDevelopmentUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = "set-but-never-used";
  let executed = false;
  try {
    await assert.rejects(
      runIntegrationTests({ projectRoot: fixture.root, testUri: undefined, execute: () => { executed = true; return 0; } }),
      /MONGODB_TEST_URI/,
    );
    assert.equal(executed, false);
  } finally {
    if (previousDevelopmentUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousDevelopmentUri;
  }
});

test("Atlas runner requires opt-in and forwards only the explicit Atlas flag", async (t) => {
  const fixture = await makeProject(t);
  const previousAtlasOptIn = process.env[ATLAS_TEST_OPT_IN];
  let readinessChecks = 0;
  let executions = 0;
  delete process.env[ATLAS_TEST_OPT_IN];
  try {
    await assert.rejects(
      runIntegrationTests({
        projectRoot: fixture.root,
        testUri: VALID_ATLAS_URI,
        checkDatabase: () => { readinessChecks += 1; return true; },
        execute: () => { executions += 1; return 0; },
      }),
      /signalist_test/,
    );
    assert.equal(readinessChecks, 0);
    assert.equal(executions, 0);

    process.env[ATLAS_TEST_OPT_IN] = "true";
    const result = await runIntegrationTests({
      projectRoot: fixture.root,
      testUri: VALID_ATLAS_URI,
      checkDatabase: () => { readinessChecks += 1; return true; },
      execute: () => { executions += 1; return 0; },
    });
    assert.equal(result, 0);
    assert.equal(readinessChecks, 1);
    assert.equal(executions, 1);
    assert.equal(makeIntegrationChildEnvironment(VALID_ATLAS_URI)[ATLAS_TEST_OPT_IN], "true");
    assert.equal(makeIntegrationChildEnvironment(VALID_ATLAS_URI).MONGODB_URI, undefined);
  } finally {
    if (previousAtlasOptIn === undefined) delete process.env[ATLAS_TEST_OPT_IN];
    else process.env[ATLAS_TEST_OPT_IN] = previousAtlasOptIn;
  }
});

test("verifies listed hashes and sends only approved test paths to the executor", async (t) => {
  const fixture = await makeProject(t);
  let executedFiles: string[] = [];
  let readinessChecks = 0;
  const result = await runIntegrationTests({
    projectRoot: fixture.root,
    testUri: VALID_URI,
    checkDatabase: () => { readinessChecks += 1; return true; },
    execute: (files) => { executedFiles = files; return 0; },
  });
  assert.equal(result, 0);
  assert.equal(readinessChecks, 1);
  assert.deepEqual(executedFiles, [fixture.testFile]);
});

test("checked-in integration manifest verifies before the readiness gate without connecting", async () => {
  let readinessChecked = false;
  await assert.rejects(
    runIntegrationTests({
      projectRoot: process.cwd(),
      testUri: VALID_URI,
      checkDatabase: () => { readinessChecked = true; return false; },
    }),
    /readiness failed/,
  );
  assert.equal(readinessChecked, true);
});

test("refuses to execute approved tests when topology readiness fails", async (t) => {
  const fixture = await makeProject(t);
  let executed = false;
  await assert.rejects(
    runIntegrationTests({
      projectRoot: fixture.root,
      testUri: VALID_URI,
      checkDatabase: () => false,
      execute: () => { executed = true; return 0; },
    }),
    /readiness failed/,
  );
  assert.equal(executed, false);
});

test("runner does not import dotenv, app bootstrap, or development database connector", async () => {
  const source = await readFile(new URL("../scripts/run-integration-tests.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /dotenv|server\/src\/(?:app|index|database)\.ts/);
});

test("test database helper never drops a database or collection", async () => {
  const source = await readFile(new URL("../server/src/test-database.ts", import.meta.url), "utf8");
  assert.match(source, /Database-wide test resets are disabled/);
  assert.doesNotMatch(source, /dropDatabase|dropCollection|dropIndexes|syncIndexes/);
});

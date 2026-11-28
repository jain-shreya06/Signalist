import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validateTestMongoUri } from "../server/src/test-database-config.ts";

/*
Threat model: this runner prevents accidental database misconfiguration and accidental
execution of tests whose manifest approval/hash is missing or stale. It is not a
JavaScript sandbox. Approved tests run with the current Node process user's permissions;
it does not defend against malicious repository changes or deliberately hostile tests.
Approving a test requires reviewing its source and deliberately adding its path and SHA-256
to the manifest. Hashing alone is not code review or a sandbox.
*/
export const MANIFEST_PATH = "tests/integration-allowlist.json";
export const REQUIRED_SUPPORT_FILES = [
  "scripts/test-db.mjs",
  "server/src/test-database-config.ts",
  "server/src/test-database-readiness.ts",
  "server/src/test-database.ts",
];
const ATLAS_TEST_OPT_IN = "SIGNALIST_ATLAS_TESTS";

const TEST_DIRECTORY = "tests/integration";
const TEST_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.test\.ts$/;
const WINDOWS_RESERVED_FILE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

function fail(message) {
  throw new Error(message);
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isWithin(root, candidate) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === ""
    || (pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot));
}

function validateRelativePath(path) {
  if (typeof path !== "string" || path.length === 0 || path.includes("\\") || isAbsolute(path)) {
    fail("Integration manifest contains an unsafe path.");
  }
  const segments = path.split("/");
  if (segments.some((segment) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment))) {
    fail("Integration manifest contains an unsafe path.");
  }
  return segments;
}

function validateEntries(entries, expectedPaths, entryLabel) {
  if (!Array.isArray(entries)) fail(`Integration manifest ${entryLabel} must be an array.`);
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(`Integration manifest ${entryLabel} contains an invalid entry.`);
    }
    const keys = Object.keys(entry).sort();
    if (keys.join(",") !== "path,sha256") fail(`Integration manifest ${entryLabel} entry must contain only path and sha256.`);
    const segments = validateRelativePath(entry.path);
    if (!expectedPaths(entry.path, segments)) fail(`Integration manifest ${entryLabel} path is not allowed.`);
    if (seen.has(entry.path)) fail(`Integration manifest contains a duplicate ${entryLabel} path.`);
    seen.add(entry.path);
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      fail(`Integration manifest ${entryLabel} hash is invalid.`);
    }
  }
  return seen;
}

export function parseIntegrationManifest(contents) {
  let manifest;
  try {
    manifest = JSON.parse(contents);
  } catch {
    fail("Integration manifest is malformed JSON.");
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || manifest.version !== 1) {
    fail("Integration manifest has an unsupported format.");
  }
  const topLevelKeys = Object.keys(manifest).sort();
  if (topLevelKeys.join(",") !== "supportFiles,tests,version") {
    fail("Integration manifest has unexpected or missing fields.");
  }

  const tests = validateEntries(
    manifest.tests,
    (path, segments) => segments.length === 3
      && segments[0] === "tests"
      && segments[1] === "integration"
      && TEST_FILE_NAME.test(segments[2])
      && !WINDOWS_RESERVED_FILE_NAME.test(segments[2]),
    "test",
  );
  if (tests.size === 0) fail("Integration manifest has no approved tests; refusing to execute an empty suite.");

  const supportFiles = validateEntries(
    manifest.supportFiles,
    (path) => REQUIRED_SUPPORT_FILES.includes(path),
    "support file",
  );
  if (
    supportFiles.size !== REQUIRED_SUPPORT_FILES.length
    || REQUIRED_SUPPORT_FILES.some((path) => !supportFiles.has(path))
  ) {
    fail("Integration manifest must approve the database validation, readiness, and connection helpers.");
  }

  return manifest;
}

async function resolveSafePath(projectRoot, relativePath, expectedKind = "file") {
  const segments = validateRelativePath(relativePath);
  let current = projectRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    current = join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink()) fail("Integration files may not be symlinks.");
    if (index < segments.length - 1 && !info.isDirectory()) fail("Integration path parent is not a directory.");
    const canonical = await realpath(current);
    if (!isWithin(projectRoot, canonical)) fail("Integration file resolves outside the project root.");
  }
  const info = await lstat(current);
  if (expectedKind === "directory" ? !info.isDirectory() : !info.isFile()) {
    fail(expectedKind === "directory" ? "Integration test path is not a directory." : "Approved integration path is not a regular file.");
  }
  return current;
}

async function verifyFile(projectRoot, entry) {
  const path = await resolveSafePath(projectRoot, entry.path);
  const bytes = await readFile(path);
  if (digest(bytes) !== entry.sha256) fail(`SHA-256 mismatch for approved integration file: ${entry.path}`);
  return path;
}

export async function verifyIntegrationManifest(projectRootPath, manifest) {
  const projectRoot = await realpath(projectRootPath);
  const rootInfo = await lstat(projectRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) fail("Project root is not a canonical directory.");

  const testDirectory = await resolveSafePath(projectRoot, TEST_DIRECTORY, "directory");
  const testDirectoryInfo = await lstat(testDirectory);
  if (!testDirectoryInfo.isDirectory()) fail("Integration test path is not a directory.");

  const entries = await readdir(testDirectory, { withFileTypes: true });
  if (entries.some((entry) => entry.isSymbolicLink() || !entry.isFile() || !TEST_FILE_NAME.test(entry.name))) {
    fail("Integration directory contains an unexpected filesystem entry.");
  }

  const discovered = entries.map((entry) => `${TEST_DIRECTORY}/${entry.name}`).sort();
  const approved = manifest.tests.map((entry) => entry.path).sort();
  if (discovered.length !== approved.length || discovered.some((path, index) => path !== approved[index])) {
    fail("Discovered integration tests do not exactly match the approved manifest.");
  }

  const files = [];
  for (const entry of manifest.supportFiles) files.push(await verifyFile(projectRoot, entry));
  for (const entry of manifest.tests) files.push(await verifyFile(projectRoot, entry));
  return { projectRoot, testFiles: manifest.tests.map((entry) => join(projectRoot, ...entry.path.split("/"))) };
}

async function loadManifest(projectRoot) {
  const manifestPath = await resolveSafePath(projectRoot, MANIFEST_PATH);
  const contents = await readFile(manifestPath, "utf8");
  return parseIntegrationManifest(contents);
}

export function makeIntegrationChildEnvironment(testUri) {
  const env = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.MONGODB_TEST_URI = testUri;
  env.SIGNALIST_INTEGRATION_TESTS = "true";
  if (process.env[ATLAS_TEST_OPT_IN] === "true") env[ATLAS_TEST_OPT_IN] = "true";
  return env;
}

function checkDatabaseReadiness(projectRoot, testUri) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/test-db.mjs"],
    { cwd: projectRoot, env: makeIntegrationChildEnvironment(testUri), stdio: "inherit" },
  );
  if (result.error) fail(`Unable to start the integration database readiness check (${result.error.name}).`);
  return result.status === 0;
}

function executeApprovedTests(testFiles, projectRoot, testUri) {
  console.log("Integration approval: manifest paths and SHA-256 hashes verified.");
  console.log("Database selection: the validated test-only URI and topology check target signalist_test.");
  console.log("Execution model: approved tests are trusted JavaScript, not sandboxed code.");
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--test", "--test-concurrency=1", ...testFiles],
    { cwd: projectRoot, env: makeIntegrationChildEnvironment(testUri), stdio: "inherit" },
  );
  if (result.error) fail(`Unable to start the integration test runner (${result.error.name}).`);
  return result.status ?? 1;
}

export async function runIntegrationTests({
  projectRoot,
  testUri,
  execute = executeApprovedTests,
  checkDatabase = checkDatabaseReadiness,
}) {
  const validatedUri = validateTestMongoUri(testUri);
  const canonicalRoot = await realpath(projectRoot);
  const manifest = await loadManifest(canonicalRoot);
  const verified = await verifyIntegrationManifest(canonicalRoot, manifest);
  if (!checkDatabase(verified.projectRoot, validatedUri)) {
    fail("Integration database readiness failed; tests were not run.");
  }
  return execute(verified.testFiles, verified.projectRoot, validatedUri);
}

async function main() {
  const scriptPath = await realpath(fileURLToPath(import.meta.url));
  const projectRoot = await realpath(resolve(dirname(scriptPath), ".."));
  return runIntegrationTests({ projectRoot, testUri: process.env.MONGODB_TEST_URI });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then(
    (status) => { process.exitCode = status; },
    (error) => {
      const message = error instanceof Error ? error.message : "Integration test configuration failed.";
      console.error(`Integration tests refused: ${message}`);
      process.exitCode = 1;
    },
  );
}

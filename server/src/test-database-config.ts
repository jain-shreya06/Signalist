import { isIP } from "node:net";
import { MongoClient } from "mongodb";

export const TEST_DATABASE_NAME = "signalist_test";
export const ATLAS_TEST_OPT_IN = "SIGNALIST_ATLAS_TESTS";

export type TestMongoTarget = "local" | "atlas";

const URI_ERROR_MESSAGE = `MONGODB_TEST_URI must target exactly ${TEST_DATABASE_NAME} using an approved local URI or explicitly opted-in Atlas URI.`;
const ALLOWED_QUERY_OPTIONS = new Set(["replicaset", "retrywrites", "w", "appname"]);
const ATLAS_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+mongodb\.net$/;

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost") return true;
  const ipVersion = isIP(hostname);
  if (ipVersion === 4) return hostname.split(".", 1)[0] === "127";
  return ipVersion === 6 && hostname === "::1";
}

function validateQueryOptions(searchParams: URLSearchParams): void {
  const seen = new Set<string>();
  for (const [key, value] of searchParams) {
    const normalizedKey = key.toLowerCase();
    if (!ALLOWED_QUERY_OPTIONS.has(normalizedKey) || seen.has(normalizedKey)) throw new Error();
    seen.add(normalizedKey);

    if (normalizedKey === "replicaset" && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(value)) throw new Error();
    if (normalizedKey === "retrywrites" && value !== "true" && value !== "false") throw new Error();
    if (normalizedKey === "w" && value !== "majority" && !/^\d{1,3}$/.test(value)) throw new Error();
    if (normalizedKey === "appname" && (value.length === 0 || value.length > 128)) throw new Error();
  }
}

function isDevelopmentTestTarget(uri: URL, developmentUri: string | undefined): boolean {
  if (typeof developmentUri !== "string" || developmentUri.trim().length === 0) return false;
  try {
    const development = new URL(developmentUri.trim());
    const developmentPath = decodeURIComponent(development.pathname.slice(1));
    const developmentTargetsTestDatabase = developmentPath === TEST_DATABASE_NAME
      || [...development.searchParams].some(([key, value]) =>
        (key.toLowerCase() === "dbname" || key.toLowerCase() === "database") && value === TEST_DATABASE_NAME,
      );
    return development.protocol === uri.protocol
      && development.host.toLowerCase() === uri.host.toLowerCase()
      && developmentTargetsTestDatabase;
  } catch {
    return false;
  }
}

function parseAndValidateTestMongoUri(
  value: string | undefined,
  atlasOptIn: boolean,
): Readonly<{ uri: string; target: TestMongoTarget }> {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(URI_ERROR_MESSAGE);

  const uri = value.trim();
  try {
    if (uri.includes("#")) throw new Error();
    new MongoClient(uri);
    const parsed = new URL(uri);
    if (isDevelopmentTestTarget(parsed, process.env.MONGODB_URI)) throw new Error();
    if (parsed.pathname !== `/${TEST_DATABASE_NAME}`) throw new Error();

    const authority = uri.slice(uri.indexOf("://") + 3).split(/[/?#]/, 1)[0]!;
    const hosts = authority.slice(authority.lastIndexOf("@") + 1);
    if (!hosts) throw new Error();

    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    let target: TestMongoTarget;
    if (parsed.protocol === "mongodb:") {
      if (hosts.includes(",") || !isLoopbackHostname(hostname)) throw new Error();
      target = "local";
    } else if (parsed.protocol === "mongodb+srv:") {
      if (
        !atlasOptIn
        || parsed.port
        || hosts.includes(",")
        || isIP(hostname)
        || !ATLAS_HOSTNAME.test(hostname)
      ) throw new Error();
      target = "atlas";
    } else {
      throw new Error();
    }

    validateQueryOptions(parsed.searchParams);
    return { uri, target };
  } catch {
    throw new Error(URI_ERROR_MESSAGE);
  }
}

/** Validates without connecting and never includes URI contents in errors. */
export function validateTestMongoUri(
  value: string | undefined,
): string {
  return parseAndValidateTestMongoUri(value, process.env[ATLAS_TEST_OPT_IN] === "true").uri;
}

export function getTestMongoTarget(value: string | undefined): TestMongoTarget {
  return parseAndValidateTestMongoUri(value, process.env[ATLAS_TEST_OPT_IN] === "true").target;
}

import { isIP } from "node:net";
import { MongoClient } from "mongodb";

export const TEST_DATABASE_NAME = "signalist_test";

const URI_ERROR_MESSAGE = `MONGODB_TEST_URI must target the local ${TEST_DATABASE_NAME} MongoDB database.`;
const ALLOWED_QUERY_OPTIONS = new Set(["replicaset", "retrywrites", "w", "appname"]);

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

/** Validates the target without connecting; only one local host and the exact test database are allowed. */
export function validateTestMongoUri(value: string | undefined): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(URI_ERROR_MESSAGE);

  const uri = value.trim();
  try {
    if (uri.includes("#")) throw new Error();
    new MongoClient(uri);
    const parsed = new URL(uri);
    if (parsed.protocol !== "mongodb:" || parsed.pathname !== `/${TEST_DATABASE_NAME}`) throw new Error();

    const authority = uri.slice(uri.indexOf("://") + 3).split(/[/?#]/, 1)[0]!;
    const hosts = authority.slice(authority.lastIndexOf("@") + 1);
    if (!hosts || hosts.includes(",")) throw new Error();

    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!isLoopbackHostname(hostname)) throw new Error();

    validateQueryOptions(parsed.searchParams);
  } catch {
    throw new Error(URI_ERROR_MESSAGE);
  }

  return uri;
}

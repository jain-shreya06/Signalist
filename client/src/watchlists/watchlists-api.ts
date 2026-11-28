import {
  MARKET_DATA_EXCHANGES,
  normalizeInstrumentIdentity,
  type InstrumentIdentity,
} from "../market-data/market-data-api";

export const WATCHLIST_EXCHANGES = MARKET_DATA_EXCHANGES;
export type WatchlistExchange = InstrumentIdentity["exchange"];

export type WatchlistInstrumentIdentity = InstrumentIdentity;

export type WatchlistInstrument = Readonly<WatchlistInstrumentIdentity & {
  id: string;
  addedAt: string;
}>;

export type WatchlistSummary = Readonly<{
  id: string;
  name: string;
  instrumentCount: number;
  createdAt: string;
  updatedAt: string;
}>;

export type Watchlist = Readonly<WatchlistSummary & {
  instruments: readonly WatchlistInstrument[];
}>;

export type WatchlistApiErrorCode =
  | "unauthorized"
  | "invalid_name"
  | "duplicate_name"
  | "watchlist_limit_reached"
  | "watchlist_not_found"
  | "invalid_instrument"
  | "duplicate_instrument"
  | "instrument_limit_reached"
  | "instrument_not_found"
  | "invalid_order"
  | "invalid_request"
  | "concurrent_modification"
  | "unavailable"
  | "network_error"
  | "invalid_response";

const MAX_NAME_LENGTH = 64;
const MAX_WATCHLISTS = 20;
const MAX_INSTRUMENTS = 250;
const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export class WatchlistApiError extends Error {
  constructor(readonly code: WatchlistApiErrorCode) {
    super(code);
    this.name = "WatchlistApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => Object.hasOwn(value, key));
}

function isDateString(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function normalizeWatchlistIdentity(value: unknown): WatchlistInstrumentIdentity | null {
  return normalizeInstrumentIdentity(value);
}

function parseSummary(value: unknown): WatchlistSummary | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["id", "name", "instrumentCount", "createdAt", "updatedAt"])) return null;
  if (
    typeof value.id !== "string" || !OBJECT_ID_PATTERN.test(value.id) ||
    typeof value.name !== "string" || value.name.trim().length === 0 || value.name.length > MAX_NAME_LENGTH ||
    typeof value.instrumentCount !== "number" || !Number.isSafeInteger(value.instrumentCount) ||
    value.instrumentCount < 0 || value.instrumentCount > MAX_INSTRUMENTS ||
    !isDateString(value.createdAt) || !isDateString(value.updatedAt)
  ) return null;
  return {
    id: value.id,
    name: value.name,
    instrumentCount: value.instrumentCount,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function parseInstrument(value: unknown): WatchlistInstrument | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["id", "exchange", "symbol", "addedAt"])) return null;
  const identity = normalizeWatchlistIdentity(value);
  if (!identity || typeof value.id !== "string" || !OBJECT_ID_PATTERN.test(value.id) || !isDateString(value.addedAt)) return null;
  return { ...identity, id: value.id, addedAt: value.addedAt };
}

export function parseWatchlist(value: unknown): Watchlist | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["id", "name", "instrumentCount", "createdAt", "updatedAt", "instruments"])) return null;
  const summary = parseSummary({
    id: value.id,
    name: value.name,
    instrumentCount: value.instrumentCount,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  });
  if (!summary || !Array.isArray(value.instruments) || value.instruments.length !== summary.instrumentCount) return null;
  const instruments: WatchlistInstrument[] = [];
  const identities = new Set<string>();
  for (const rawInstrument of value.instruments) {
    const instrument = parseInstrument(rawInstrument);
    if (!instrument) return null;
    const identity = `${instrument.exchange}:${instrument.symbol}`;
    if (identities.has(identity)) return null;
    identities.add(identity);
    instruments.push(instrument);
  }
  return { ...summary, instruments };
}

export type WatchlistApi = ReturnType<typeof createWatchlistApi>;

export function createWatchlistApi(fetcher: typeof fetch = fetch) {
  async function request(path: string, method = "GET", body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(path, {
        method,
        credentials: "include",
        cache: "no-store",
        headers: body === undefined ? { accept: "application/json" } : {
          accept: "application/json",
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new WatchlistApiError("network_error");
    }

    if (!response.ok) {
      let code: WatchlistApiErrorCode = response.status === 401 ? "unauthorized" : "unavailable";
      try {
        const payload: unknown = await response.json();
        if (isRecord(payload) && typeof payload.error === "string" && isApiErrorCode(payload.error)) {
          code = payload.error;
        }
      } catch {
        // Keep the status-derived safe error when the response body is not JSON.
      }
      throw new WatchlistApiError(code);
    }

    try {
      return await response.json();
    } catch {
      throw new WatchlistApiError("invalid_response");
    }
  }

  async function parseList(payload: unknown): Promise<readonly WatchlistSummary[]> {
    if (!isRecord(payload) || !hasOnlyKeys(payload, ["watchlists"]) || !Array.isArray(payload.watchlists) || payload.watchlists.length > MAX_WATCHLISTS) {
      throw new WatchlistApiError("invalid_response");
    }
    const watchlists: WatchlistSummary[] = [];
    const ids = new Set<string>();
    for (const rawWatchlist of payload.watchlists) {
      const watchlist = parseSummary(rawWatchlist);
      if (!watchlist || ids.has(watchlist.id)) throw new WatchlistApiError("invalid_response");
      ids.add(watchlist.id);
      watchlists.push(watchlist);
    }
    return watchlists;
  }

  async function parseOne(payload: unknown, key: "watchlist" | "instrument"): Promise<Watchlist | WatchlistInstrument> {
    if (!isRecord(payload) || !hasOnlyKeys(payload, [key])) throw new WatchlistApiError("invalid_response");
    const parsed = key === "watchlist" ? parseWatchlist(payload[key]) : parseInstrument(payload[key]);
    if (!parsed) throw new WatchlistApiError("invalid_response");
    return parsed;
  }

  async function list(): Promise<readonly WatchlistSummary[]> {
    return parseList(await request("/api/watchlists"));
  }

  async function get(watchlistId: string): Promise<Watchlist> {
    return await parseOne(await request(`/api/watchlists/${encodeURIComponent(watchlistId)}`), "watchlist") as Watchlist;
  }

  async function create(name: string): Promise<Watchlist> {
    return await parseOne(await request("/api/watchlists", "POST", { name }), "watchlist") as Watchlist;
  }

  async function rename(watchlistId: string, name: string): Promise<Watchlist> {
    return await parseOne(await request(`/api/watchlists/${encodeURIComponent(watchlistId)}`, "PATCH", { name }), "watchlist") as Watchlist;
  }

  async function remove(watchlistId: string): Promise<void> {
    const payload = await request(`/api/watchlists/${encodeURIComponent(watchlistId)}`, "DELETE");
    if (!isRecord(payload) || !hasOnlyKeys(payload, ["deleted"]) || payload.deleted !== true) {
      throw new WatchlistApiError("invalid_response");
    }
  }

  async function addInstrument(watchlistId: string, instrument: WatchlistInstrumentIdentity): Promise<WatchlistInstrument> {
    const normalized = normalizeWatchlistIdentity(instrument);
    if (!normalized) throw new WatchlistApiError("invalid_instrument");
    return await parseOne(await request(
      `/api/watchlists/${encodeURIComponent(watchlistId)}/instruments`, "POST", normalized,
    ), "instrument") as WatchlistInstrument;
  }

  async function removeInstrument(watchlistId: string, instrument: WatchlistInstrumentIdentity): Promise<void> {
    const normalized = normalizeWatchlistIdentity(instrument);
    if (!normalized) throw new WatchlistApiError("invalid_instrument");
    const payload = await request(`/api/watchlists/${encodeURIComponent(watchlistId)}/instruments`, "DELETE", normalized);
    if (!isRecord(payload) || !hasOnlyKeys(payload, ["removed"]) || payload.removed !== true) {
      throw new WatchlistApiError("invalid_response");
    }
  }

  async function reorderWatchlists(watchlistIds: readonly string[]): Promise<readonly WatchlistSummary[]> {
    return parseList(await request("/api/watchlists/order", "PATCH", { watchlistIds }));
  }

  async function reorderInstruments(watchlistId: string, instrumentIds: readonly string[]): Promise<Watchlist> {
    return await parseOne(await request(
      `/api/watchlists/${encodeURIComponent(watchlistId)}/instruments/order`, "PATCH", { instrumentIds },
    ), "watchlist") as Watchlist;
  }

  return Object.freeze({ list, get, create, rename, remove, addInstrument, removeInstrument, reorderWatchlists, reorderInstruments });
}

function isApiErrorCode(value: string): value is WatchlistApiErrorCode {
  return [
    "unauthorized", "invalid_name", "duplicate_name", "watchlist_limit_reached", "watchlist_not_found",
    "invalid_instrument", "duplicate_instrument", "instrument_limit_reached", "instrument_not_found",
    "invalid_order", "invalid_request", "concurrent_modification", "unavailable", "network_error", "invalid_response",
  ].includes(value);
}

export const watchlistApi = createWatchlistApi();
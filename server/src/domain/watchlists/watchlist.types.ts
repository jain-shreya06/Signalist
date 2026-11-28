import { validateInstrumentIdentity } from "../market-data/market-data.validation.js";
import type { InstrumentIdentity } from "../market-data/market-data.types.js";

export const WATCHLIST_LIMITS = Object.freeze({
  maxWatchlistsPerUser: 20,
  maxNameLength: 64,
  maxInstrumentsPerWatchlist: 250,
  maxUserIdLength: 255,
});

export type WatchlistInstrument = Readonly<InstrumentIdentity & {
  id: string;
  addedAt: Date;
}>;

export type WatchlistRecord = Readonly<{
  id: string;
  name: string;
  nameKey: string;
  instrumentCount: number;
  instruments: readonly WatchlistInstrument[];
  createdAt: Date;
  updatedAt: Date;
}>;

export type WatchlistSnapshot = Readonly<{
  revision: number;
  watchlists: readonly WatchlistRecord[];
}>;

export type WatchlistSummary = Readonly<{
  id: string;
  name: string;
  instrumentCount: number;
  createdAt: Date;
  updatedAt: Date;
}>;

export type WatchlistInstrumentInput = InstrumentIdentity;

export type WatchlistErrorCode =
  | "unauthorized"
  | "invalid_name"
  | "duplicate_name"
  | "watchlist_limit_reached"
  | "watchlist_not_found"
  | "invalid_instrument"
  | "duplicate_instrument"
  | "instrument_not_found"
  | "instrument_limit_reached"
  | "invalid_order"
  | "concurrent_modification"
  | "unavailable";

export function normalizeWatchlistName(value: unknown):
  | { success: true; name: string; nameKey: string }
  | { success: false } {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return { success: false };
  }
  const name = value.trim().replace(/\s+/gu, " ");
  if (!name || name.length > WATCHLIST_LIMITS.maxNameLength) return { success: false };
  const nameKey = name.normalize("NFKC").toLocaleLowerCase("en-IN");
  return nameKey ? { success: true, name, nameKey } : { success: false };
}

export function normalizeWatchlistInstrument(value: unknown):
  | { success: true; instrument: WatchlistInstrumentInput }
  | { success: false } {
  const validated = validateInstrumentIdentity(value);
  return validated.success
    ? { success: true, instrument: validated.instrument }
    : { success: false };
}
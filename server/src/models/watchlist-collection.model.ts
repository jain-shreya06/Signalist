import { Schema, model, models, Types, type Document, type Model } from "mongoose";
import {
  normalizeWatchlistName,
  WATCHLIST_LIMITS,
} from "../domain/watchlists/watchlist.types.js";
import {
  normalizeSymbol,
  validateExchange,
} from "../domain/market-data/market-data.validation.js";

export interface WatchlistInstrumentSubdocument {
  _id: Types.ObjectId;
  exchange: "NSE" | "BSE";
  symbol: string;
  addedAt: Date;
}

export interface WatchlistSubdocument {
  _id: Types.ObjectId;
  name: string;
  nameKey: string;
  instrumentCount: number;
  instruments: WatchlistInstrumentSubdocument[];
  createdAt: Date;
  updatedAt: Date;
}

export interface WatchlistCollectionDocument extends Document {
  userId: string;
  revision: number;
  watchlistCount: number;
  watchlists: WatchlistSubdocument[];
  createdAt: Date;
  updatedAt: Date;
}

const instrumentSchema = new Schema<WatchlistInstrumentSubdocument>(
  {
    exchange: {
      type: String,
      required: true,
      enum: ["NSE", "BSE"],
      set: (value: unknown) => {
        const result = validateExchange(value);
        return result.success ? result.exchange : value;
      },
    },
    symbol: {
      type: String,
      required: true,
      set: (value: unknown) => {
        const result = normalizeSymbol(value);
        return result.success ? result.symbol : value;
      },
      validate: {
        validator: (value: string) => normalizeSymbol(value).success,
        message: "symbol must be a supported canonical Indian equity identifier.",
      },
    },
    addedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: true, id: false, versionKey: false },
);

const watchlistSchema = new Schema<WatchlistSubdocument>(
  {
    name: {
      type: String,
      required: true,
      set: (value: unknown) => {
        const result = normalizeWatchlistName(value);
        return result.success ? result.name : value;
      },
      validate: {
        validator: (value: string) => normalizeWatchlistName(value).success,
        message: "name must contain 1 to 64 printable characters.",
      },
    },
    nameKey: {
      type: String,
      required: true,
      validate: {
        validator: (value: string) => {
          const result = normalizeWatchlistName(value);
          return result.success && result.nameKey === value;
        },
        message: "nameKey must be a normalized watchlist name.",
      },
    },
    instrumentCount: {
      type: Number,
      required: true,
      default: 0,
      validate: {
        validator: (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= WATCHLIST_LIMITS.maxInstrumentsPerWatchlist,
        message: "instrumentCount must be within the watchlist limit.",
      },
    },
    instruments: {
      type: [instrumentSchema],
      default: [],
      validate: {
        validator: (values: readonly WatchlistInstrumentSubdocument[]) => {
          const identities = new Set<string>();
          for (const value of values) {
            const identity = `${value.exchange}:${value.symbol}`;
            if (identities.has(identity)) return false;
            identities.add(identity);
          }
          return true;
        },
        message: "instruments must not contain duplicate exchange and symbol identities.",
      },
    },
    createdAt: { type: Date, required: true, default: Date.now },
    updatedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: true, id: false, versionKey: false },
);

export const WatchlistCollectionSchema = new Schema<WatchlistCollectionDocument>(
  {
    userId: {
      type: String,
      required: true,
      immutable: true,
      validate: {
        validator: (value: string) => typeof value === "string" && value.trim().length > 0 && value.length <= WATCHLIST_LIMITS.maxUserIdLength,
        message: "userId must be a non-blank authenticated identity.",
      },
    },
    revision: {
      type: Number,
      required: true,
      default: 0,
      validate: { validator: (value: number) => Number.isSafeInteger(value) && value >= 0 },
    },
    watchlistCount: {
      type: Number,
      required: true,
      default: 0,
      validate: {
        validator: (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= WATCHLIST_LIMITS.maxWatchlistsPerUser,
        message: "watchlistCount must be within the user watchlist limit.",
      },
    },
    watchlists: { type: [watchlistSchema], default: [] },
  },
  {
    collection: "watchlist_collections",
    timestamps: true,
    versionKey: false,
  },
);

WatchlistCollectionSchema.index(
  { userId: 1 },
  { unique: true, name: "uniq_watchlist_collections_userId" },
);

export const WatchlistCollection: Model<WatchlistCollectionDocument> =
  (models.WatchlistCollection as Model<WatchlistCollectionDocument> | undefined) ??
  model<WatchlistCollectionDocument>("WatchlistCollection", WatchlistCollectionSchema);

/** Create the declared owner index without dropping or reconciling existing indexes. */
export async function ensureWatchlistCollectionIndexes(): Promise<void> {
  await WatchlistCollection.createIndexes();
}
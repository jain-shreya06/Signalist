import { Schema, model, models, type Document, type Model } from "mongoose";
import { EXCHANGES, type Position as PositionFields } from "../domain/trading.types.js";
import {
  isNonBlankString,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "../domain/trading-validation.js";

export interface PositionDocument extends PositionFields, Document {}

const POSITION_IDENTITY_FIELDS = new Set(["userId", "exchange", "symbol"]);

function identityFieldForPath(path: string): string | null {
  const field = path.split(".", 1)[0];
  return POSITION_IDENTITY_FIELDS.has(field!) ? field! : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPositionIdentityIsUnchanged(update: unknown): void {
  if (Array.isArray(update)) {
    throw new Error("Pipeline updates are not supported for Position documents.");
  }
  if (!isRecord(update)) return;

  const modifiedFields = new Set<string>();
  for (const [operator, value] of Object.entries(update)) {
    if (operator === "$rename" && isRecord(value)) {
      for (const [source, destination] of Object.entries(value)) {
        const sourceField = identityFieldForPath(source);
        const destinationField = typeof destination === "string"
          ? identityFieldForPath(destination)
          : null;
        if (sourceField) modifiedFields.add(sourceField);
        if (destinationField) modifiedFields.add(destinationField);
      }
    } else if (operator.startsWith("$") && isRecord(value)) {
      for (const path of Object.keys(value)) {
        const field = identityFieldForPath(path);
        if (field) modifiedFields.add(field);
      }
    } else {
      const field = identityFieldForPath(operator);
      if (field) modifiedFields.add(field);
    }
  }

  if (modifiedFields.size > 0) {
    throw new Error(`Position identity fields are immutable: ${[...modifiedFields].join(", ")}.`);
  }
}

export const PositionSchema = new Schema<PositionDocument>(
  {
    userId: {
      type: String,
      required: true,
      immutable: true,
      validate: {
        validator: isNonBlankString,
        message: "userId must be a non-blank string.",
      },
    },
    exchange: {
      type: String,
      required: true,
      enum: EXCHANGES,
      immutable: true,
      set: normalizeTradingIdentifier,
    },
    symbol: {
      type: String,
      required: true,
      immutable: true,
      set: normalizeTradingIdentifier,
      validate: {
        validator: isStockSymbol,
        message: "symbol must be a valid normalized exchange listing symbol.",
      },
    },
    quantity: {
      type: Number,
      required: true,
      validate: {
        validator: isPositiveSafeInteger,
        message: "quantity must be a positive safe integer number of shares.",
      },
    },
    reservedQuantity: {
      type: Number,
      required: true,
      default: 0,
      validate: {
        validator: isNonNegativeSafeInteger,
        message: "reservedQuantity must be a non-negative safe integer.",
      },
    },
    costBasisPaise: {
      type: Number,
      required: true,
      validate: {
        validator: isNonNegativeSafeInteger,
        message: "costBasisPaise must be a non-negative safe integer.",
      },
    },
  },
  {
    collection: "positions",
    timestamps: true,
    versionKey: false,
  },
);

for (const operation of ["updateOne", "updateMany", "findOneAndUpdate"] as const) {
  PositionSchema.pre(operation, function rejectPositionIdentityChanges() {
    assertPositionIdentityIsUnchanged(this.getUpdate());
  });
}

for (const operation of ["replaceOne", "findOneAndReplace"] as const) {
  PositionSchema.pre(operation, function rejectPositionReplacement() {
    throw new Error("Replacement updates are not supported for Position documents.");
  });
}

PositionSchema.index(
  { userId: 1, exchange: 1, symbol: 1 },
  { unique: true, name: "uniq_positions_user_exchange_symbol" },
);

export const Position: Model<PositionDocument> =
  (models.Position as Model<PositionDocument> | undefined) ??
  model<PositionDocument>("Position", PositionSchema);

/** Create declared position indexes without dropping or reconciling existing indexes. */
export async function ensurePositionIndexes(): Promise<void> {
  await Position.createIndexes();
}

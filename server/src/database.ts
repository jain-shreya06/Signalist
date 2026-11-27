import mongoose from "mongoose";

const CONNECTION_OPTIONS = {
  connectTimeoutMS: 5_000,
  serverSelectionTimeoutMS: 5_000,
};


let connectionPromise: Promise<typeof mongoose> | null = null;

export class MissingMongoUriError extends Error {
  constructor() {
    super("MONGODB_URI is not configured.");
    this.name = "MissingMongoUriError";
  }
}

export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}




export async function connectToDatabase(): Promise<typeof mongoose> {
  if (isDatabaseConnected()) return mongoose;
  if (mongoose.connection.readyState === 2 && connectionPromise) return connectionPromise;

  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new MissingMongoUriError();

  const attempt = mongoose.connect(uri, CONNECTION_OPTIONS);
  connectionPromise = attempt.catch((error: unknown) => {
    const errorName = error instanceof Error ? error.name : "UnknownError";
    console.error(`MongoDB connection failed (${errorName}).`);
    connectionPromise = null;
    throw new Error("MongoDB connection failed.");
  });

  return connectionPromise;
}

export async function disconnectFromDatabase(): Promise<void> {
  if (connectionPromise) await connectionPromise.catch(() => undefined);
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  connectionPromise = null;
}

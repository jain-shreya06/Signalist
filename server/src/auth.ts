import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import mongoose from "mongoose";
import { isDatabaseConnected } from "./database.js";

async function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET must be configured.");

  const baseURL = process.env.BETTER_AUTH_URL;
  if (!baseURL) throw new Error("BETTER_AUTH_URL must be configured.");

  const db = mongoose.connection.db;
  if (!isDatabaseConnected() || !db) throw new Error("MongoDB connection is unavailable.");

  const trustedOrigins = [new URL(baseURL).origin];
  if (process.env.NODE_ENV !== "production") {
    trustedOrigins.push("http://127.0.0.1:5173");
  }

  return betterAuth({
    database: mongodbAdapter(db as unknown as Parameters<typeof mongodbAdapter>[0]),
    secret,
    baseURL,
    trustedOrigins,
    emailAndPassword: {
      enabled: true,
      disableSignUp: false,
      requireEmailVerification: false,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true,
    },
  });
}

let authPromise: ReturnType<typeof createAuth> | undefined;

export function getAuth() {
  if (!authPromise) {
    authPromise = createAuth().catch((error: unknown) => {
      authPromise = undefined;
      throw error;
    });
  }
  return authPromise;
}

import type { ClientSession } from "mongoose";

export function isActiveTransactionSession(value: unknown): value is ClientSession {
  if (typeof value !== "object" || value === null || !("inTransaction" in value)) return false;
  const inTransaction = value.inTransaction;
  if (typeof inTransaction !== "function") return false;
  try {
    return inTransaction.call(value) === true;
  } catch {
    return false;
  }
}
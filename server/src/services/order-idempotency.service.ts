import type { ClientSession } from "mongoose";
import { createMarketOrderRequestFingerprint, isValidIdempotencyKey } from "../domain/order-idempotency.js";
import type {
  IdempotencyFinalState,
  NewOrderIdempotencyRecord,
  OrderIdempotencyRecord,
} from "../models/order-idempotency.model.js";
import {
  ensureOrderIdempotencyIndexes,
  orderIdempotencyRepository,
} from "../models/order-idempotency.model.js";

export type IdempotencyClaim = Readonly<{
  recordId: string;
  userId: string;
  idempotencyKey: string;
  requestFingerprint: string;
}>;

export type ExistingClaimSource = "existing_record" | "duplicate_key_race";

export type IdempotencyClaimResult =
  | { kind: "claimed"; claim: IdempotencyClaim }
  | { kind: "in_progress"; source: ExistingClaimSource }
  | { kind: "completed_result_replay"; source: ExistingClaimSource; resultReference: string }
  | { kind: "rejected_result_replay"; source: ExistingClaimSource; rejectionCode: string }
  | { kind: "idempotency_conflict"; source: ExistingClaimSource }
  | { kind: "invalid_idempotency_key" }
  | { kind: "invalid_authenticated_user" }
  | { kind: "invalid_market_order_request" }
  | { kind: "duplicate_key_race" }
  | { kind: "persistence_failure" };

export type IdempotencyFinalizationResult =
  | { kind: "finalized" }
  | { kind: "invalid_claim" }
  | { kind: "invalid_result_reference" }
  | { kind: "invalid_rejection_code" }
  | { kind: "state_conflict" }
  | { kind: "persistence_failure" };

export type IdempotencyClaimInspection = Readonly<{
  recordId: string;
  userId: string;
  requestFingerprint: string;
  status: OrderIdempotencyRecord["status"];
  resultReference?: string;
  rejectionCode?: string;
  finalizedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}>;

export type IdempotencyInspectionResult =
  | { kind: "found"; claim: IdempotencyClaimInspection }
  | { kind: "not_found" }
  | { kind: "invalid_identity" }
  | { kind: "persistence_failure" };

type IdempotencyRepository = {
  ensureIndexes: () => Promise<void>;
  create: (record: NewOrderIdempotencyRecord) => Promise<OrderIdempotencyRecord>;
  findByIdentity: (
    userId: string,
    idempotencyKey: string,
    session?: ClientSession,
  ) => Promise<OrderIdempotencyRecord | null>;
  finalize: (
    claim: Pick<IdempotencyClaim, "recordId" | "userId" | "requestFingerprint">,
    finalState: IdempotencyFinalState,
    session?: ClientSession,
  ) => Promise<boolean>;
};

type IdempotencyServiceDependencies = {
  repository: IdempotencyRepository;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isIdempotencyDuplicateKeyError(error: unknown): boolean {
  if (!isRecord(error) || error.code !== 11000 || !isRecord(error.keyPattern)) return false;
  const keys = Object.keys(error.keyPattern).sort();
  return (
    keys.length === 2 &&
    keys[0] === "idempotencyKey" &&
    keys[1] === "userId" &&
    error.keyPattern.userId === 1 &&
    error.keyPattern.idempotencyKey === 1
  );
}

function hasValidUserId(userId: unknown): userId is string {
  return typeof userId === "string" && userId.trim().length > 0 && userId.length <= 255;
}

function hasValidRequest(request: unknown): boolean {
  try {
    createMarketOrderRequestFingerprint("validation-user", request);
    return true;
  } catch {
    return false;
  }
}

function existingResult(
  record: OrderIdempotencyRecord,
  userId: string,
  idempotencyKey: string,
  requestFingerprint: string,
  source: ExistingClaimSource,
): IdempotencyClaimResult {
  if (record.userId !== userId || record.idempotencyKey !== idempotencyKey) {
    return { kind: "persistence_failure" };
  }
  if (record.requestFingerprint !== requestFingerprint) {
    return { kind: "idempotency_conflict", source };
  }

  if (record.status === "in_progress") return { kind: "in_progress", source };
  if (record.status === "completed" && isSafeReference(record.resultReference)) {
    return { kind: "completed_result_replay", source, resultReference: record.resultReference };
  }
  if (record.status === "rejected" && isSafeRejectionCode(record.rejectionCode)) {
    return { kind: "rejected_result_replay", source, rejectionCode: record.rejectionCode };
  }
  return { kind: "persistence_failure" };
}

function isValidClaim(claim: IdempotencyClaim): boolean {
  return (
    typeof claim === "object" &&
    claim !== null &&
    typeof claim.recordId === "string" &&
    claim.recordId.length > 0 &&
    hasValidUserId(claim.userId) &&
    isValidIdempotencyKey(claim.idempotencyKey) &&
    /^[a-f0-9]{64}$/.test(claim.requestFingerprint)
  );
}

function isSafeReference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{1,128}$/.test(value);
}

function isSafeRejectionCode(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value);
}

function inspectionDate(value: Date | null): Date | null {
  return value instanceof Date && Number.isSafeInteger(value.getTime())
    ? new Date(value.getTime())
    : null;
}

export function createOrderIdempotencyService(
  dependencies: IdempotencyServiceDependencies,
) {
  let indexInitialization: Promise<void> | null = null;

  function ensureIndexesOnce(): Promise<void> {
    indexInitialization ??= dependencies.repository.ensureIndexes().catch((error: unknown) => {
      indexInitialization = null;
      throw error;
    });
    return indexInitialization;
  }

  async function findExisting(
    userId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    source: ExistingClaimSource,
  ): Promise<IdempotencyClaimResult> {
    const existing = await dependencies.repository.findByIdentity(userId, idempotencyKey);
    return existing
      ? existingResult(existing, userId, idempotencyKey, requestFingerprint, source)
      : { kind: source === "duplicate_key_race" ? "duplicate_key_race" : "persistence_failure" };
  }

  return {
    /**
     * Read-only, owner-and-key-scoped metadata for privileged manual investigation.
     * This is intentionally not exposed by an application route.
     */
    async inspect(userId: unknown, idempotencyKey: unknown): Promise<IdempotencyInspectionResult> {
      if (!hasValidUserId(userId) || !isValidIdempotencyKey(idempotencyKey)) {
        return { kind: "invalid_identity" };
      }
      try {
        const record = await dependencies.repository.findByIdentity(userId, idempotencyKey);
        if (!record) return { kind: "not_found" };
        if (record.userId !== userId || record.idempotencyKey !== idempotencyKey) {
          return { kind: "persistence_failure" };
        }

        return {
          kind: "found",
          claim: {
            recordId: record.recordId,
            userId: record.userId,
            requestFingerprint: record.requestFingerprint,
            status: record.status,
            ...(isSafeReference(record.resultReference) ? { resultReference: record.resultReference } : {}),
            ...(isSafeRejectionCode(record.rejectionCode) ? { rejectionCode: record.rejectionCode } : {}),
            finalizedAt: inspectionDate(record.finalizedAt),
            createdAt: inspectionDate(record.createdAt),
            updatedAt: inspectionDate(record.updatedAt),
          },
        };
      } catch {
        return { kind: "persistence_failure" };
      }
    },

    async claim(
      userId: unknown,
      idempotencyKey: unknown,
      request: unknown,
    ): Promise<IdempotencyClaimResult> {
      if (!isValidIdempotencyKey(idempotencyKey)) return { kind: "invalid_idempotency_key" };
      if (!hasValidUserId(userId)) return { kind: "invalid_authenticated_user" };
      if (!hasValidRequest(request)) return { kind: "invalid_market_order_request" };

      const requestFingerprint = createMarketOrderRequestFingerprint(userId, request);
      try {
        await ensureIndexesOnce();
        const existing = await dependencies.repository.findByIdentity(userId, idempotencyKey);
        if (existing) {
          return existingResult(existing, userId, idempotencyKey, requestFingerprint, "existing_record");
        }

        try {
          const created = await dependencies.repository.create({
            userId,
            idempotencyKey,
            requestFingerprint,
          });
          if (
            created.userId !== userId ||
            created.idempotencyKey !== idempotencyKey ||
            created.requestFingerprint !== requestFingerprint ||
            created.status !== "in_progress" ||
            created.recordId.length === 0
          ) return { kind: "persistence_failure" };

          return {
            kind: "claimed",
            claim: { recordId: created.recordId, userId, idempotencyKey, requestFingerprint },
          };
        } catch (error) {
          if (!isIdempotencyDuplicateKeyError(error)) return { kind: "persistence_failure" };
          return await findExisting(userId, idempotencyKey, requestFingerprint, "duplicate_key_race");
        }
      } catch {
        return { kind: "persistence_failure" };
      }
    },

    async markCompleted(
      claim: IdempotencyClaim,
      resultReference: unknown,
      session?: ClientSession,
    ): Promise<IdempotencyFinalizationResult> {
      if (!isValidClaim(claim)) return { kind: "invalid_claim" };
      if (!isSafeReference(resultReference)) return { kind: "invalid_result_reference" };
      try {
        const updated = await dependencies.repository.finalize(
          claim,
          { status: "completed", resultReference },
          session,
        );
        return updated ? { kind: "finalized" } : { kind: "state_conflict" };
      } catch {
        return { kind: "persistence_failure" };
      }
    },

    async markRejected(
      claim: IdempotencyClaim,
      rejectionCode: unknown,
      session?: ClientSession,
    ): Promise<IdempotencyFinalizationResult> {
      if (!isValidClaim(claim)) return { kind: "invalid_claim" };
      if (!isSafeRejectionCode(rejectionCode)) return { kind: "invalid_rejection_code" };
      try {
        const updated = await dependencies.repository.finalize(
          claim,
          { status: "rejected", rejectionCode },
          session,
        );
        return updated ? { kind: "finalized" } : { kind: "state_conflict" };
      } catch {
        return { kind: "persistence_failure" };
      }
    },
  };
}

export const orderIdempotencyService = createOrderIdempotencyService({
  repository: {
    ...orderIdempotencyRepository,
    ensureIndexes: ensureOrderIdempotencyIndexes,
  },
});
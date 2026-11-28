import type { ClientSession } from "mongoose";
import { validateMarketOrderRequest } from "../domain/market-order-request.js";
import { isValidIdempotencyKey } from "../domain/order-idempotency.js";
import { calculateGrossExecutionValuePaise } from "../domain/trade-execution.js";
import { isNonNegativeSafeInteger, isNonBlankString } from "../domain/trading-validation.js";
import type { ValidatedMarketOrderRequest } from "../domain/trading.types.js";
import type { PortfolioDocument } from "../models/portfolio.model.js";
import {
  orderIdempotencyService,
  type IdempotencyClaim,
  type IdempotencyClaimResult,
  type IdempotencyFinalizationResult,
} from "./order-idempotency.service.js";
import type {
  MarketOrderEligibilityReason,
  MarketOrderEligibilityResult,
  MarketOrderQuoteReference,
} from "./market-order-eligibility.service.js";
import { getVerifiedMarketOrderEligibilityResult } from "./market-order-eligibility.service.js";
import { MongoTransactionError, withMongoTransaction } from "./mongo-transaction.service.js";
import {
  orderLifecycle,
  type OrderLifecycleExecutionResult,
  type OrderLifecycleResult,
} from "./order-lifecycle.service.js";
import { fillPendingOrderForCoordinatedExecution } from "./order-lifecycle.internal.js";
import { portfolioPersistence, type PortfolioCashMutationResult } from "./portfolio-persistence.service.js";
import { positionPersistence, type PositionMutationResult } from "./position-persistence.service.js";
import { limitOrderService } from "./limit-order-persistence.service.js";

const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;
const REJECTION_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type SellExecutionResult =
  | Readonly<{
      kind: "filled";
      replayed: false;
      idempotencyOutcome: "completed";
      orderId: string;
      tradeId: string;
      status: "FILLED";
      exchange: ValidatedMarketOrderRequest["exchange"];
      symbol: string;
      side: "SELL";
      quantity: number;
      executionPricePaise: number;
      grossValuePaise: number;
      currency: "INR";
      providerId: string;
      providerAt: Date;
      quoteFetchedAt: Date;
      dataMode: "realtime";
      executedAt: Date;
      availableCashPaise: number;
      position: Readonly<{ quantity: number; costBasisPaise: number }> | null;
    }>
  | Readonly<{
      kind: "replayed";
      replayed: true;
      idempotencyOutcome: "completed_replay";
      resultReference: string;
      status: "FILLED";
    }>
  | Readonly<{
      kind: "rejected";
      replayed: boolean;
      idempotencyOutcome: "rejected" | "rejected_replay";
      rejectionCode: string;
      orderId?: string;
      eligibilityReason?: MarketOrderEligibilityReason;
    }>
  | Readonly<{ kind: "in_progress" }>
  | Readonly<{ kind: "idempotency_conflict" }>
  | Readonly<{ kind: "invalid_authenticated_user" }>
  | Readonly<{ kind: "invalid_idempotency_key" }>
  | Readonly<{ kind: "invalid_request" }>
  | Readonly<{ kind: "unsupported_side" }>
  | Readonly<{ kind: "persistence_failure" }>
  | Readonly<{ kind: "position_update_failed" }>
  | Readonly<{ kind: "transaction_unsupported" }>
  | Readonly<{ kind: "transaction_unavailable" }>
  | Readonly<{ kind: "transaction_aborted" }>
  | Readonly<{ kind: "transaction_commit_failed" }>
  | Readonly<{ kind: "transaction_commit_unknown" }>;

export type SellExecutionDependencies = Readonly<{
  claimIdempotency: (
    userId: unknown,
    idempotencyKey: unknown,
    request: unknown,
  ) => Promise<IdempotencyClaimResult>;
  startClaimHeartbeat?: (claim: IdempotencyClaim) => () => void;
  makeClaimRetryable?: (claim: IdempotencyClaim) => Promise<IdempotencyFinalizationResult>;
  markClaimUncertain?: (claim: IdempotencyClaim) => Promise<IdempotencyFinalizationResult>;
  evaluateEligibility: (request: ValidatedMarketOrderRequest) => Promise<MarketOrderEligibilityResult>;
  revalidateSession: (eligibility: unknown) => Promise<MarketOrderEligibilityResult>;
  finalizeRejectedClaim: (
    claim: IdempotencyClaim,
    rejectionCode: string,
  ) => Promise<IdempotencyFinalizationResult>;
  withTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
  fillPendingOrderInTransaction: (
    input: { userId: unknown; orderId: unknown; eligibility: unknown },
    session: ClientSession,
  ) => Promise<OrderLifecycleExecutionResult>;
  expirePendingOrdersInTransaction?: (userId: string, session: ClientSession) => Promise<void>;
  lifecycle: Readonly<{
    prepare: () => Promise<void>;
    createPendingOrderInTransaction: (
      input: { userId: unknown; request: unknown; claim: IdempotencyClaim },
      session: ClientSession,
    ) => Promise<OrderLifecycleResult>;
    rejectPendingOrderInTransaction: (
      input: { userId: unknown; orderId: unknown; rejectionCode: unknown },
      session: ClientSession,
    ) => Promise<OrderLifecycleResult>;
    rejectClaimedOrderInTransaction: (
      input: {
        userId: unknown;
        request: unknown;
        claim: IdempotencyClaim;
        rejectionCode: unknown;
      },
      session: ClientSession,
    ) => Promise<OrderLifecycleResult>;
  }>;
  portfolio: Readonly<{
    prepare: () => Promise<void>;
    findForUser: (userId: string, session: ClientSession) => Promise<PortfolioDocument | null>;
    creditAvailableCash: (
      userId: string,
      amountPaise: number,
      session: ClientSession,
    ) => Promise<PortfolioCashMutationResult>;
  }>;
  position: Readonly<{
    prepare: () => Promise<void>;
    removePositionForSale: (
      input: { userId: unknown; exchange: unknown; symbol: unknown; quantity: unknown },
      session: ClientSession,
    ) => Promise<PositionMutationResult>;
  }>;
  now: () => Date;
}>;

function isValidUserId(value: unknown): value is string {
  return isNonBlankString(value) && value.length <= 255;
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function sameRequest(
  left: ValidatedMarketOrderRequest,
  right: ValidatedMarketOrderRequest,
): boolean {
  return left.exchange === right.exchange &&
    left.symbol === right.symbol &&
    left.side === right.side &&
    left.orderType === right.orderType &&
    left.quantity === right.quantity;
}

function sameQuote(left: MarketOrderQuoteReference, right: MarketOrderQuoteReference): boolean {
  return left.exchange === right.exchange &&
    left.symbol === right.symbol &&
    left.currency === right.currency &&
    left.lastTradedPricePaise === right.lastTradedPricePaise &&
    left.providerId === right.providerId &&
    left.providerAt.getTime() === right.providerAt.getTime() &&
    left.fetchedAt.getTime() === right.fetchedAt.getTime() &&
    left.dataMode === right.dataMode &&
    left.freshness === right.freshness;
}


function isSafeRejectionCode(value: unknown): value is string {
  return typeof value === "string" && REJECTION_CODE_PATTERN.test(value);
}

function transactionFailure(error: unknown): SellExecutionResult {
  if (error instanceof MongoTransactionError) return { kind: error.code };
  return { kind: "persistence_failure" };
}

async function updateClaimAfterTransactionFailure(
  dependencies: Pick<SellExecutionDependencies, "makeClaimRetryable" | "markClaimUncertain">,
  claim: IdempotencyClaim,
  error: unknown,
): Promise<void> {
  if (!(error instanceof MongoTransactionError)) return;
  if (error.code === "transaction_unsupported" || error.code === "transaction_unavailable" || error.code === "transaction_aborted") {
    await dependencies.makeClaimRetryable?.(claim);
  } else if (error.code === "transaction_commit_unknown" || error.code === "transaction_commit_failed") {
    await dependencies.markClaimUncertain?.(claim);
  }
}

function lifecycleFailure(result: OrderLifecycleResult | OrderLifecycleExecutionResult): SellExecutionResult {
  switch (result.kind) {
    case "transaction_unsupported":
    case "transaction_unavailable":
    case "transaction_aborted":
    case "transaction_commit_failed":
    case "transaction_commit_unknown":
      return { kind: result.kind };
    default:
      return { kind: "persistence_failure" };
  }
}

function idempotencyOutcome(result: IdempotencyClaimResult): SellExecutionResult | undefined {
  switch (result.kind) {
    case "claimed":
      return undefined;
    case "in_progress":
      return { kind: "in_progress" };
    case "idempotency_conflict":
      return { kind: "idempotency_conflict" };
    case "completed_result_replay":
      return OBJECT_ID_PATTERN.test(result.resultReference)
        ? {
            kind: "replayed",
            replayed: true,
            idempotencyOutcome: "completed_replay",
            resultReference: result.resultReference,
            status: "FILLED",
          }
        : { kind: "persistence_failure" };
    case "rejected_result_replay":
      return isSafeRejectionCode(result.rejectionCode)
        ? {
            kind: "rejected",
            replayed: true,
            idempotencyOutcome: "rejected_replay",
            rejectionCode: result.rejectionCode,
          }
        : { kind: "persistence_failure" };
    case "invalid_idempotency_key":
      return { kind: "invalid_idempotency_key" };
    case "invalid_authenticated_user":
      return { kind: "invalid_authenticated_user" };
    case "invalid_market_order_request":
      return { kind: "invalid_request" };
    default:
      return { kind: "persistence_failure" };
  }
}

function isPortfolioUsable(portfolio: PortfolioDocument, userId: string): boolean {
  return portfolio.userId === userId &&
    portfolio.currency === "INR" &&
    isNonNegativeSafeInteger(portfolio.availableCashPaise) &&
    isNonNegativeSafeInteger(portfolio.reservedCashPaise);
}

class RejectionAfterRollback extends Error {
  constructor(readonly rejectionCode: string) {
    super("SELL transaction must roll back before recording the rejection.");
    this.name = "RejectionAfterRollback";
  }
}

export function createSellExecutionService(dependencies: SellExecutionDependencies) {
  async function persistRejectedClaim(
    userId: string,
    request: ValidatedMarketOrderRequest,
    claim: IdempotencyClaim,
    rejectionCode: string,
    eligibilityReason?: MarketOrderEligibilityReason,
  ): Promise<SellExecutionResult> {
    let callbackStarted = false;
    try {
      await dependencies.lifecycle.prepare();
      const lifecycleResult = await dependencies.withTransaction(async (session) => {
        callbackStarted = true;
        const result = await dependencies.lifecycle.rejectClaimedOrderInTransaction({
          userId,
          request,
          claim,
          rejectionCode,
        }, session);
        if (result.kind !== "rejected") throw new Error("SELL rejection transaction must abort.");
        return result;
      });
      if (lifecycleResult.kind !== "rejected") return lifecycleFailure(lifecycleResult);
      return {
        kind: "rejected",
        replayed: false,
        idempotencyOutcome: "rejected",
        rejectionCode: lifecycleResult.rejectionCode,
        orderId: lifecycleResult.orderId,
        ...(eligibilityReason === undefined ? {} : { eligibilityReason }),
      };
    } catch (error) {
      if (!callbackStarted) {
        try {
          const finalized = await dependencies.finalizeRejectedClaim(claim, rejectionCode);
          if (finalized.kind === "finalized") {
            return {
              kind: "rejected",
              replayed: false,
              idempotencyOutcome: "rejected",
              rejectionCode,
              ...(eligibilityReason === undefined ? {} : { eligibilityReason }),
            };
          }
        } catch {
          return { kind: "persistence_failure" };
        }
        return { kind: "persistence_failure" };
      }
      await updateClaimAfterTransactionFailure(dependencies, claim, error);
      return transactionFailure(error);
    }
  }

  return Object.freeze({
    async execute(input: {
      authenticatedUserId: unknown;
      idempotencyKey: unknown;
      request: unknown;
    }): Promise<SellExecutionResult> {
      if (!isValidUserId(input.authenticatedUserId)) return { kind: "invalid_authenticated_user" };
      if (!isValidIdempotencyKey(input.idempotencyKey)) return { kind: "invalid_idempotency_key" };
      const requestValidation = validateMarketOrderRequest(input.request);
      if (!requestValidation.success) return { kind: "invalid_request" };
      const request = requestValidation.request;
      if (request.side !== "SELL") return { kind: "unsupported_side" };

      let claimResult: IdempotencyClaimResult;
      try {
        claimResult = await dependencies.claimIdempotency(
          input.authenticatedUserId,
          input.idempotencyKey,
          request,
        );
      } catch {
        return { kind: "persistence_failure" };
      }
      const replayOrFailure = idempotencyOutcome(claimResult);
      if (replayOrFailure) return replayOrFailure;
      if (claimResult.kind !== "claimed") return { kind: "persistence_failure" };
      const claim = claimResult.claim;
      const userId = input.authenticatedUserId;
      const stopHeartbeat = dependencies.startClaimHeartbeat?.(claim);
      try {

      let eligibility: MarketOrderEligibilityResult;
      try {
        eligibility = await dependencies.evaluateEligibility(request);
      } catch {
        eligibility = { eligible: false, reason: "provider_error" };
      }
      if (!eligibility.eligible) {
        return persistRejectedClaim(userId, request, claim, eligibility.reason, eligibility.reason);
      }

      const checkedEligibility = getVerifiedMarketOrderEligibilityResult(eligibility);
      if (!checkedEligibility || !sameRequest(checkedEligibility.request, request)) {
        return persistRejectedClaim(userId, request, claim, "execution_evidence_invalidated");
      }
      const quote = checkedEligibility.quote;
      const grossValue = calculateGrossExecutionValuePaise(request.quantity, quote.lastTradedPricePaise);
      if (!grossValue.success) {
        return persistRejectedClaim(userId, request, claim, "invalid_execution_arithmetic");
      }

      try {
        await Promise.all([
          dependencies.lifecycle.prepare(),
          dependencies.portfolio.prepare(),
          dependencies.position.prepare(),
        ]);
      } catch {
        await dependencies.makeClaimRetryable?.(claim);
        return { kind: "persistence_failure" };
      }

      let refreshedEligibility: MarketOrderEligibilityResult;
      try {
        refreshedEligibility = await dependencies.revalidateSession(eligibility);
      } catch {
        refreshedEligibility = { eligible: false, reason: "session_unknown" };
      }
      if (!refreshedEligibility.eligible) {
        return persistRejectedClaim(
          userId,
          request,
          claim,
          refreshedEligibility.reason,
          refreshedEligibility.reason,
        );
      }
      const refreshedEvidence = getVerifiedMarketOrderEligibilityResult(refreshedEligibility);
      if (
        !refreshedEvidence ||
        !sameRequest(refreshedEvidence.request, request) ||
        !sameQuote(refreshedEvidence.quote, quote)
      ) {
        return persistRejectedClaim(userId, request, claim, "execution_evidence_invalidated");
      }
      eligibility = refreshedEligibility;

      let abortedResult: SellExecutionResult | undefined;
      let executionEvidenceExpired = false;
      let rejectionAfterRollback: string | undefined;
      try {
        return await dependencies.withTransaction(async (session) => {
          abortedResult = undefined;
          executionEvidenceExpired = false;
          rejectionAfterRollback = undefined;
          const currentInstant = dependencies.now();
          const currentEvidence = getVerifiedMarketOrderEligibilityResult(eligibility, currentInstant);
          if (!isValidDate(currentInstant) || !currentEvidence || !sameRequest(currentEvidence.request, request)) {
            const rejected = await dependencies.lifecycle.rejectClaimedOrderInTransaction({
              userId,
              request,
              claim,
              rejectionCode: "execution_evidence_invalidated",
            }, session);
            if (rejected.kind !== "rejected") {
              abortedResult = lifecycleFailure(rejected);
              throw new Error("SELL rejection transaction must abort.");
            }
            return {
              kind: "rejected",
              replayed: false,
              idempotencyOutcome: "rejected",
              rejectionCode: rejected.rejectionCode,
              orderId: rejected.orderId,
            };
          }

          const created = await dependencies.lifecycle.createPendingOrderInTransaction({
            userId,
            request,
            claim,
          }, session);
          if (created.kind !== "created") {
            abortedResult = lifecycleFailure(created);
            throw new Error("SELL order creation failed.");
          }

          await dependencies.expirePendingOrdersInTransaction?.(userId, session);

          let portfolio: PortfolioDocument | null;
          try {
            portfolio = await dependencies.portfolio.findForUser(userId, session);
          } catch {
            abortedResult = { kind: "persistence_failure" };
            throw new Error("SELL portfolio lookup failed.");
          }
          if (portfolio === null || !isPortfolioUsable(portfolio, userId)) {
            const rejected = await dependencies.lifecycle.rejectPendingOrderInTransaction({
              userId,
              orderId: created.orderId,
              rejectionCode: "portfolio_unavailable",
            }, session);
            if (rejected.kind !== "rejected") {
              abortedResult = lifecycleFailure(rejected);
              throw new Error("SELL rejection transaction must abort.");
            }
            return {
              kind: "rejected",
              replayed: false,
              idempotencyOutcome: "rejected",
              rejectionCode: rejected.rejectionCode,
              orderId: rejected.orderId,
            };
          }

          if (BigInt(portfolio.availableCashPaise) + BigInt(grossValue.grossValuePaise) > MAX_SAFE_INTEGER_BIGINT) {
            const rejected = await dependencies.lifecycle.rejectPendingOrderInTransaction({
              userId,
              orderId: created.orderId,
              rejectionCode: "sale_proceeds_overflow",
            }, session);
            if (rejected.kind !== "rejected") {
              abortedResult = lifecycleFailure(rejected);
              throw new Error("SELL rejection transaction must abort.");
            }
            return {
              kind: "rejected",
              replayed: false,
              idempotencyOutcome: "rejected",
              rejectionCode: rejected.rejectionCode,
              orderId: rejected.orderId,
            };
          }

          let position: PositionMutationResult;
          try {
            position = await dependencies.position.removePositionForSale({
              userId,
              exchange: request.exchange,
              symbol: request.symbol,
              quantity: request.quantity,
            }, session);
          } catch {
            abortedResult = { kind: "persistence_failure" };
            throw new Error("SELL position update failed.");
          }
          if (position.kind === "position_not_found" || position.kind === "insufficient_quantity") {
            const rejected = await dependencies.lifecycle.rejectPendingOrderInTransaction({
              userId,
              orderId: created.orderId,
              rejectionCode: position.kind === "position_not_found"
                ? "position_unavailable"
                : "insufficient_position_quantity",
            }, session);
            if (rejected.kind !== "rejected") {
              abortedResult = lifecycleFailure(rejected);
              throw new Error("SELL rejection transaction must abort.");
            }
            return {
              kind: "rejected",
              replayed: false,
              idempotencyOutcome: "rejected",
              rejectionCode: rejected.rejectionCode,
              orderId: rejected.orderId,
            };
          }
          if (position.kind !== "updated" && position.kind !== "deleted") {
            abortedResult = position.kind === "concurrent_update"
              ? { kind: "position_update_failed" }
              : { kind: "persistence_failure" };
            throw new Error("SELL position mutation must abort.");
          }

          let credit: PortfolioCashMutationResult;
          try {
            credit = await dependencies.portfolio.creditAvailableCash(
              userId,
              grossValue.grossValuePaise,
              session,
            );
          } catch {
            abortedResult = { kind: "persistence_failure" };
            throw new Error("SELL cash credit failed.");
          }
          if (credit.kind === "missing_portfolio_or_cash_overflow") {
            rejectionAfterRollback = "sale_proceeds_unavailable";
            throw new RejectionAfterRollback(rejectionAfterRollback);
          }
          if (credit.kind !== "updated") {
            abortedResult = { kind: "persistence_failure" };
            throw new Error("SELL cash credit did not apply.");
          }

          const filled = await dependencies.fillPendingOrderInTransaction({
            userId,
            orderId: created.orderId,
            eligibility,
          }, session);
          if (filled.kind === "invalid_execution_evidence") {
            executionEvidenceExpired = true;
            throw new Error("SELL execution evidence is no longer eligible.");
          }
          if (filled.kind !== "filled") {
            abortedResult = lifecycleFailure(filled);
            throw new Error("SELL lifecycle fill failed.");
          }
          const filledGrossValue = calculateGrossExecutionValuePaise(
            filled.filledQuantity,
            filled.execution.executionPricePaise,
          );
          if (
            filled.filledQuantity !== request.quantity ||
            filled.execution.executionPricePaise !== quote.lastTradedPricePaise ||
            filled.execution.currency !== quote.currency ||
            filled.execution.providerId !== quote.providerId ||
            filled.execution.providerAt.getTime() !== quote.providerAt.getTime() ||
            filled.execution.quoteFetchedAt.getTime() !== quote.fetchedAt.getTime() ||
            !isValidDate(filled.execution.executedAt) ||
            filled.execution.executedAt.getTime() < quote.fetchedAt.getTime() ||
            filled.execution.dataMode !== "realtime" ||
            !filledGrossValue.success ||
            filledGrossValue.grossValuePaise !== grossValue.grossValuePaise
          ) {
            abortedResult = { kind: "persistence_failure" };
            throw new Error("SELL lifecycle result did not match the accepted quote.");
          }

          return {
            kind: "filled",
            replayed: false,
            idempotencyOutcome: "completed",
            orderId: filled.orderId,
            tradeId: filled.tradeId,
            status: "FILLED",
            exchange: request.exchange,
            symbol: request.symbol,
            side: "SELL",
            quantity: filled.filledQuantity,
            executionPricePaise: filled.execution.executionPricePaise,
            grossValuePaise: grossValue.grossValuePaise,
            currency: "INR",
            providerId: filled.execution.providerId,
            providerAt: new Date(filled.execution.providerAt.getTime()),
            quoteFetchedAt: new Date(filled.execution.quoteFetchedAt.getTime()),
            dataMode: "realtime",
            executedAt: new Date(filled.execution.executedAt.getTime()),
            availableCashPaise: portfolio.availableCashPaise + grossValue.grossValuePaise,
            position: position.kind === "deleted" ? null : position.position,
          };
        });
      } catch (error) {
        const failure = transactionFailure(error);
        await updateClaimAfterTransactionFailure(dependencies, claim, error);
        if (failure.kind === "transaction_commit_unknown" || failure.kind === "transaction_commit_failed" ||
          failure.kind === "transaction_unsupported" || failure.kind === "transaction_unavailable") return failure;
        if (rejectionAfterRollback) {
          return persistRejectedClaim(userId, request, claim, rejectionAfterRollback);
        }
        if (executionEvidenceExpired) {
          return persistRejectedClaim(userId, request, claim, "execution_evidence_invalidated");
        }
        if (abortedResult && abortedResult.kind !== "persistence_failure") return abortedResult;
        return failure;
      }
      } finally {
        stopHeartbeat?.();
      }
    },
  });
}

/** Binds the established persistence and transaction services; eligibility remains explicit. */
export function createPersistedSellExecutionService(
  eligibilityService: Readonly<{
    evaluate: (request: ValidatedMarketOrderRequest) => Promise<MarketOrderEligibilityResult>;
    revalidateSession: (eligibility: unknown) => Promise<MarketOrderEligibilityResult>;
  }>,
  now: () => Date = () => new Date(),
) {
  return createSellExecutionService({
    claimIdempotency: (userId, idempotencyKey, request) =>
      orderIdempotencyService.claim(userId, idempotencyKey, request),
    startClaimHeartbeat: (claim) => orderIdempotencyService.startHeartbeat(claim),
    makeClaimRetryable: (claim) => orderIdempotencyService.makeRetryable(claim),
    markClaimUncertain: (claim) => orderIdempotencyService.markUncertain(claim),
    evaluateEligibility: (request) => eligibilityService.evaluate(request),
    revalidateSession: (eligibility) => eligibilityService.revalidateSession(eligibility),
    finalizeRejectedClaim: (claim, rejectionCode) => orderIdempotencyService.markRejected(claim, rejectionCode),
    withTransaction: withMongoTransaction,
    fillPendingOrderInTransaction: (input, session) =>
      fillPendingOrderForCoordinatedExecution(orderLifecycle, input, session),
    expirePendingOrdersInTransaction: (userId, session) =>
      limitOrderService.expirePendingOrdersInTransaction(userId, session),
    lifecycle: orderLifecycle,
    portfolio: portfolioPersistence,
    position: positionPersistence,
    now,
  });
}

import { isDatabaseConnected } from "../database.js";
import { EXCHANGES, type Exchange } from "../domain/trading.types.js";
import { isOrderFillStateConsistent } from "../domain/order-rules.js";
import {
  isNonNegativeSafeInteger,
  isNonBlankString,
  isPositiveSafeInteger,
  isStockSymbol,
  normalizeTradingIdentifier,
} from "../domain/trading-validation.js";
import { Order } from "../models/order.model.js";
import { OrderIdempotencyRecordModel } from "../models/order-idempotency.model.js";
import { BackgroundJob } from "../models/background-job.model.js";
import { Portfolio } from "../models/portfolio.model.js";
import { PriceAlert } from "../models/price-alert.model.js";
import { Position } from "../models/position.model.js";
import { Trade } from "../models/trade.model.js";
import { STARTING_CASH_PAISE } from "./portfolio-initialization.service.js";

export const RECONCILIATION_FINDING_CODES = {
  FINANCIAL_OWNER_ID_INVALID: "FINANCIAL_OWNER_ID_INVALID",
  FINANCIAL_INSTRUMENT_IDENTITY_INVALID: "FINANCIAL_INSTRUMENT_IDENTITY_INVALID",
  ORDER_FILL_STATE_INVALID: "ORDER_FILL_STATE_INVALID",
  ORDER_FILLED_WITHOUT_TRADE: "ORDER_FILLED_WITHOUT_TRADE",
  ORDER_TRADE_FILL_COUNT_UNEXPECTED: "ORDER_TRADE_FILL_COUNT_UNEXPECTED",
  ORDER_STATUS_INCONSISTENT_WITH_TRADES: "ORDER_STATUS_INCONSISTENT_WITH_TRADES",
  ORDER_TRADE_OWNER_MISMATCH: "ORDER_TRADE_OWNER_MISMATCH",
  ORDER_TRADE_INSTRUMENT_MISMATCH: "ORDER_TRADE_INSTRUMENT_MISMATCH",
  ORDER_TRADE_SIDE_MISMATCH: "ORDER_TRADE_SIDE_MISMATCH",
  ORDER_TRADE_QUANTITY_MISMATCH: "ORDER_TRADE_QUANTITY_MISMATCH",
  ORDER_TRADE_FILL_SEQUENCE_UNEXPECTED: "ORDER_TRADE_FILL_SEQUENCE_UNEXPECTED",
  ORDER_TRADE_EXECUTION_PRICE_MISMATCH: "ORDER_TRADE_EXECUTION_PRICE_MISMATCH",
  TRADE_WITHOUT_ORDER: "TRADE_WITHOUT_ORDER",
  TRADE_DUPLICATE_FILL_SEQUENCE: "TRADE_DUPLICATE_FILL_SEQUENCE",
  ORDER_IDEMPOTENCY_CLAIM_MISSING: "ORDER_IDEMPOTENCY_CLAIM_MISSING",
  IDEMPOTENCY_ORDER_OWNER_MISMATCH: "IDEMPOTENCY_ORDER_OWNER_MISMATCH",
  IDEMPOTENCY_DUPLICATE_ORDER_ASSOCIATION: "IDEMPOTENCY_DUPLICATE_ORDER_ASSOCIATION",
  IDEMPOTENCY_DUPLICATE_RESULT_REFERENCE: "IDEMPOTENCY_DUPLICATE_RESULT_REFERENCE",
  IDEMPOTENCY_COMPLETED_ASSOCIATION_INCONSISTENT: "IDEMPOTENCY_COMPLETED_ASSOCIATION_INCONSISTENT",
  IDEMPOTENCY_REJECTED_ASSOCIATION_INCONSISTENT: "IDEMPOTENCY_REJECTED_ASSOCIATION_INCONSISTENT",
  IDEMPOTENCY_IN_PROGRESS_WITHOUT_ORDER: "IDEMPOTENCY_IN_PROGRESS_WITHOUT_ORDER",
  IDEMPOTENCY_IN_PROGRESS_WITH_EXECUTION: "IDEMPOTENCY_IN_PROGRESS_WITH_EXECUTION",
  IDEMPOTENCY_UNCERTAIN_REQUIRES_MANUAL_REVIEW: "IDEMPOTENCY_UNCERTAIN_REQUIRES_MANUAL_REVIEW",
  IDEMPOTENCY_STATE_FIELDS_INCONSISTENT: "IDEMPOTENCY_STATE_FIELDS_INCONSISTENT",
  ORDER_RECONCILIATION_REQUIRED: "ORDER_RECONCILIATION_REQUIRED",
  DEAD_LETTERED_ORDER_JOB_WITH_PENDING_ORDER: "DEAD_LETTERED_ORDER_JOB_WITH_PENDING_ORDER",
  DEAD_LETTERED_ORDER_JOB_WITHOUT_ORDER: "DEAD_LETTERED_ORDER_JOB_WITHOUT_ORDER",
  DEAD_LETTERED_ORDER_JOB_REFERENCE_MISMATCH: "DEAD_LETTERED_ORDER_JOB_REFERENCE_MISMATCH",
  DEAD_LETTERED_ORDER_JOB_WITH_RECONCILIATION_REQUIRED_ORDER: "DEAD_LETTERED_ORDER_JOB_WITH_RECONCILIATION_REQUIRED_ORDER",
  DEAD_LETTERED_ALERT_JOB_WITH_ACTIVE_ALERT: "DEAD_LETTERED_ALERT_JOB_WITH_ACTIVE_ALERT",
  DEAD_LETTERED_ALERT_JOB_WITHOUT_ALERT: "DEAD_LETTERED_ALERT_JOB_WITHOUT_ALERT",
  DEAD_LETTERED_MARKET_EVENT_WITH_INCOMPLETE_FANOUT: "DEAD_LETTERED_MARKET_EVENT_WITH_INCOMPLETE_FANOUT",
  ORDER_RESERVATION_INVALID: "ORDER_RESERVATION_INVALID",
  PORTFOLIO_RESERVED_CASH_MISMATCH: "PORTFOLIO_RESERVED_CASH_MISMATCH",
  PORTFOLIO_RESERVED_CASH_UNRECONCILABLE: "PORTFOLIO_RESERVED_CASH_UNRECONCILABLE",
  POSITION_RESERVED_QUANTITY_INVALID: "POSITION_RESERVED_QUANTITY_INVALID",
  POSITION_RESERVED_SHARES_MISMATCH: "POSITION_RESERVED_SHARES_MISMATCH",
  POSITION_RESERVED_SHARES_UNRECONCILABLE: "POSITION_RESERVED_SHARES_UNRECONCILABLE",
  POSITION_IDENTITY_INVALID: "POSITION_IDENTITY_INVALID",
  POSITION_DUPLICATE_IDENTITY: "POSITION_DUPLICATE_IDENTITY",
  POSITION_QUANTITY_INVALID: "POSITION_QUANTITY_INVALID",
  POSITION_QUANTITY_MISMATCH: "POSITION_QUANTITY_MISMATCH",
  POSITION_QUANTITY_UNRECONCILABLE: "POSITION_QUANTITY_UNRECONCILABLE",
  POSITION_MISSING_FOR_TRADE_NET: "POSITION_MISSING_FOR_TRADE_NET",
  PORTFOLIO_DUPLICATE_OWNER: "PORTFOLIO_DUPLICATE_OWNER",
  PORTFOLIO_CASH_MISMATCH: "PORTFOLIO_CASH_MISMATCH",
  PORTFOLIO_CASH_UNRECONCILABLE: "PORTFOLIO_CASH_UNRECONCILABLE",
} as const;

export type ReconciliationFindingCode =
  (typeof RECONCILIATION_FINDING_CODES)[keyof typeof RECONCILIATION_FINDING_CODES];
export type ReconciliationAssessment = "detected" | "inconclusive" | "unreconcilable";
export type ReconciliationCategory =
  | "identity"
  | "order_trade"
  | "idempotency"
  | "background_processing"
  | "reservation"
  | "position_quantity"
  | "portfolio_cash";
export type ReconciliationEntityType =
  | "portfolio"
  | "order"
  | "trade"
  | "position"
  | "price_alert"
  | "background_job"
  | "idempotency_claim"
  | "multiple";

export type ReconciliationFinding = Readonly<{
  code: ReconciliationFindingCode;
  severity: "warning" | "error";
  category: ReconciliationCategory;
  entityType: ReconciliationEntityType;
  entityIds: readonly string[];
  ownerId?: string;
  detectedAt: Date;
  description: string;
  evidence: Readonly<Record<string, string | number | boolean | null>>;
  assessment: ReconciliationAssessment;
  comparisonConclusive: boolean;
  manualReviewRecommended: boolean;
  lifecycleState?: string | null;
  relatedJobIds?: readonly string[];
  reservation?: Readonly<{
    kind: "cash" | "shares";
    amountPaise: number | null;
    quantity: number | null;
    state: "retained" | "unknown";
  }> | null;
  recoveryEvidenceNeeded?: readonly string[];
}>;

type ScanRecord = Readonly<{
  _id?: unknown;
  userId?: unknown;
  createdAt?: unknown;
}>;

export type ReconciliationPortfolioRecord = ScanRecord & Readonly<{
  currency?: unknown;
  availableCashPaise?: unknown;
  reservedCashPaise?: unknown;
  lastResetAt?: unknown;
}>;

export type ReconciliationOrderRecord = ScanRecord & Readonly<{
  exchange?: unknown;
  symbol?: unknown;
  side?: unknown;
  orderType?: unknown;
  quantity?: unknown;
  limitPricePaise?: unknown;
  filledQuantity?: unknown;
  status?: unknown;
  bracketRole?: unknown;
  rejectionCode?: unknown;
  reconciliationRequiredAt?: unknown;
  execution?: Readonly<{ executionPricePaise?: unknown }> | null;
  idempotencyRecordId?: unknown;
}>;

export type ReconciliationTradeRecord = ScanRecord & Readonly<{
  orderId?: unknown;
  exchange?: unknown;
  symbol?: unknown;
  side?: unknown;
  quantity?: unknown;
  fillSequence?: unknown;
  executionPricePaise?: unknown;
  grossValuePaise?: unknown;
}>;

export type ReconciliationPositionRecord = ScanRecord & Readonly<{
  exchange?: unknown;
  symbol?: unknown;
  quantity?: unknown;
  reservedQuantity?: unknown;
}>;

export type ReconciliationIdempotencyRecord = ScanRecord & Readonly<{
  status?: unknown;
  resultReference?: unknown;
  rejectionCode?: unknown;
  leaseExpiresAt?: unknown;
  finalizedAt?: unknown;
}>;

export type ReconciliationBackgroundJobRecord = ScanRecord & Readonly<{
  jobType?: unknown;
  status?: unknown;
  relatedOrderId?: unknown;
  sourceEventId?: unknown;
  payload?: unknown;
  orderFanoutComplete?: unknown;
  alertFanoutComplete?: unknown;
  lastErrorClass?: unknown;
  deadLetteredAt?: unknown;
}>;

export type ReconciliationPriceAlertRecord = ScanRecord & Readonly<{
  status?: unknown;
}>;

export type ReconciliationDependencies = Readonly<{
  isConnected: () => boolean;
  findPortfolios: () => Promise<readonly ReconciliationPortfolioRecord[]>;
  findOrders: () => Promise<readonly ReconciliationOrderRecord[]>;
  findTrades: () => Promise<readonly ReconciliationTradeRecord[]>;
  findPositions: () => Promise<readonly ReconciliationPositionRecord[]>;
  findIdempotencyRecords: () => Promise<readonly ReconciliationIdempotencyRecord[]>;
  findBackgroundJobs: () => Promise<readonly ReconciliationBackgroundJobRecord[]>;
  findPriceAlerts: () => Promise<readonly ReconciliationPriceAlertRecord[]>;
  now: () => Date;
}>;

export type ReconciliationReport = Readonly<{
  startedAt: Date;
  completedAt: Date;
  consistency: Readonly<{
    mode: "potentially_non_atomic";
    atomicSnapshot: false;
    details: string;
  }>;
  findings: readonly ReconciliationFinding[];
}>;

export class ReconciliationUnavailableError extends Error {
  constructor() {
    super("Reconciliation requires an already-connected database.");
    this.name = "ReconciliationUnavailableError";
  }
}

const NON_ATOMIC_SCAN_DETAILS =
  "Collections are read independently without a snapshot transaction; concurrent trading may produce transient cross-record findings.";
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function idString(value: unknown): string | null {
  if (typeof value === "string") return value.length > 0 ? value : null;
  if (typeof value !== "object" || value === null || !("toString" in value)) return null;
  try {
    const text = value.toString();
    return typeof text === "string" && text.length > 0 && text !== "[object Object]" ? text : null;
  } catch {
    return null;
  }
}

function validOwner(value: unknown): value is string {
  return isNonBlankString(value) && value.length <= 255;
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isSafeInteger(value.getTime());
}

function priceAlertIdFromPayload(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const alertId = (value as Record<string, unknown>).alertId;
  return typeof alertId === "string" && /^[a-f\d]{24}$/i.test(alertId) ? alertId : null;
}

function normalizedExchange(value: unknown): Exchange | null {
  const normalized = normalizeTradingIdentifier(value);
  return typeof normalized === "string" && EXCHANGES.some((exchange) => exchange === normalized)
    ? normalized as Exchange
    : null;
}

function identityKey(record: {
  userId?: unknown;
  exchange?: unknown;
  symbol?: unknown;
}): string | null {
  const exchange = normalizedExchange(record.exchange);
  const symbol = normalizeTradingIdentifier(record.symbol);
  if (!validOwner(record.userId) || !exchange || typeof symbol !== "string" || !isStockSymbol(symbol)) {
    return null;
  }
  return `${record.userId}\u0000${exchange}\u0000${symbol}`;
}

function isCanonicalInstrumentIdentity(record: {
  exchange?: unknown;
  symbol?: unknown;
}): boolean {
  const exchange = normalizedExchange(record.exchange);
  const symbol = normalizeTradingIdentifier(record.symbol);
  return (
    exchange !== null && record.exchange === exchange &&
    typeof symbol === "string" && isStockSymbol(symbol) && record.symbol === symbol
  );
}

function grossValueIsValid(trade: ReconciliationTradeRecord): boolean {
  if (
    !isPositiveSafeInteger(trade.quantity) ||
    !isPositiveSafeInteger(trade.executionPricePaise) ||
    !isPositiveSafeInteger(trade.grossValuePaise)
  ) return false;
  return BigInt(trade.quantity) * BigInt(trade.executionPricePaise) === BigInt(trade.grossValuePaise);
}

function findingOptions(input: {
  code: ReconciliationFindingCode;
  severity?: "warning" | "error";
  category: ReconciliationCategory;
  entityType: ReconciliationEntityType;
  entityIds: readonly (string | null)[];
  ownerId?: unknown;
  description: string;
  evidence?: Readonly<Record<string, string | number | boolean | null>>;
  assessment?: ReconciliationAssessment;
  comparisonConclusive?: boolean;
  lifecycleState?: string | null;
  relatedJobIds?: readonly string[];
  reservation?: ReconciliationFinding["reservation"];
  recoveryEvidenceNeeded?: readonly string[];
}): Omit<ReconciliationFinding, "detectedAt"> {
  const ownerId = validOwner(input.ownerId) ? { ownerId: input.ownerId } : {};
  return {
    code: input.code,
    severity: input.severity ?? "warning",
    category: input.category,
    entityType: input.entityType,
    entityIds: [...new Set(input.entityIds.filter((value): value is string => value !== null))].sort(),
    ...ownerId,
    description: input.description,
    evidence: input.evidence ?? {},
    assessment: input.assessment ?? "detected",
    comparisonConclusive: input.comparisonConclusive ?? false,
    manualReviewRecommended: true,
    ...(input.lifecycleState === undefined ? {} : { lifecycleState: input.lifecycleState }),
    ...(input.relatedJobIds === undefined ? {} : { relatedJobIds: [...new Set(input.relatedJobIds)].sort() }),
    ...(input.reservation === undefined ? {} : { reservation: input.reservation }),
    ...(input.recoveryEvidenceNeeded === undefined ? {} : {
      recoveryEvidenceNeeded: [...input.recoveryEvidenceNeeded],
    }),
  };
}

const RECOVERY_EVIDENCE_NEEDED = [
  "Authoritative order status, quantity, and execution provenance",
  "Matching Trade records and their unique order/fill references",
  "Portfolio cash and Position quantities, including reserved balances",
  "Idempotency claim state and associated operation reference",
  "Related queue job state, source event identity, and safe error summary",
] as const;

function reservationContext(order: ReconciliationOrderRecord | undefined): ReconciliationFinding["reservation"] {
  if (!order || (order.status !== "PENDING" && order.status !== "RECONCILIATION_REQUIRED")) return null;
  if (order.bracketRole === "TAKE_PROFIT" || order.bracketRole === "STOP_LOSS") return null;
  if (
    order.orderType === "LIMIT" && order.side === "BUY" &&
    isPositiveSafeInteger(order.quantity) && isPositiveSafeInteger(order.limitPricePaise)
  ) {
    const amount = BigInt(order.quantity) * BigInt(order.limitPricePaise);
    return {
      kind: "cash",
      amountPaise: amount <= MAX_SAFE_INTEGER_BIGINT ? Number(amount) : null,
      quantity: null,
      state: "retained",
    };
  }
  if (
    (order.orderType === "LIMIT" || order.orderType === "STOP_LOSS") &&
    order.side === "SELL" && isPositiveSafeInteger(order.quantity)
  ) {
    return { kind: "shares", amountPaise: null, quantity: order.quantity, state: "retained" };
  }
  return {
    kind: order.side === "BUY" ? "cash" : "shares",
    amountPaise: null,
    quantity: null,
    state: "unknown",
  };
}

function hasExpectedTradeForOrder(
  order: ReconciliationOrderRecord,
  trade: ReconciliationTradeRecord,
  orderTradeCount: number,
): boolean {
  return (
    orderTradeCount === 1 &&
    order.status === "FILLED" &&
    order.quantity === order.filledQuantity &&
    isPositiveSafeInteger(order.quantity) &&
    order.userId === trade.userId &&
    isCanonicalInstrumentIdentity(order) &&
    isCanonicalInstrumentIdentity(trade) &&
    identityKey(order) === identityKey(trade) &&
    (order.side === "BUY" || order.side === "SELL") &&
    order.side === trade.side &&
    order.quantity === trade.quantity &&
    trade.fillSequence === 1 &&
    grossValueIsValid(trade) &&
    order.execution?.executionPricePaise === trade.executionPricePaise
  );
}

function sortFindings(findings: ReconciliationFinding[]): ReconciliationFinding[] {
  return findings.sort((left, right) =>
    left.code.localeCompare(right.code) ||
    left.entityIds.join(",").localeCompare(right.entityIds.join(",")),
  );
}

export function createTradingReconciliationService(dependencies: ReconciliationDependencies) {
  return async function runDryRunReconciliation(): Promise<ReconciliationReport> {
    if (!dependencies.isConnected()) throw new ReconciliationUnavailableError();
    const startedAt = dependencies.now();
    if (!validDate(startedAt)) throw new TypeError("Reconciliation clock must return a valid Date.");

    const [portfolios, orders, trades, positions, claims, backgroundJobs, alerts] = await Promise.all([
      dependencies.findPortfolios(),
      dependencies.findOrders(),
      dependencies.findTrades(),
      dependencies.findPositions(),
      dependencies.findIdempotencyRecords(),
      dependencies.findBackgroundJobs(),
      dependencies.findPriceAlerts(),
    ]);
    const detectedAt = new Date(startedAt.getTime());
    const findings: ReconciliationFinding[] = [];
    const addFinding = (input: Parameters<typeof findingOptions>[0]) => {
      findings.push({ ...findingOptions(input), detectedAt: new Date(detectedAt.getTime()) });
    };

    const ordersById = new Map<string, ReconciliationOrderRecord>();
    const alertsById = new Map<string, ReconciliationPriceAlertRecord>();
    const expectedReservedCashByOwner = new Map<string, bigint>();
    const expectedReservedSharesByIdentity = new Map<string, bigint>();
    const reservedShareOrderIdsByIdentity = new Map<string, string[]>();
    const reservationOwnersIncomplete = new Set<string>();
    const reservationIdentitiesIncomplete = new Set<string>();
    const orderHasReservation = (order: ReconciliationOrderRecord): boolean =>
      order.status === "PENDING" || order.status === "RECONCILIATION_REQUIRED";
    for (const order of orders) {
      const orderId = idString(order._id);
      if (orderId) ordersById.set(orderId, order);
    }
    const jobsByOrderId = new Map<string, string[]>();
    for (const job of backgroundJobs) {
      const jobId = idString(job._id);
      if (!jobId) continue;
      const payloadOrderId = typeof job.payload === "object" && job.payload !== null && !Array.isArray(job.payload)
        ? (job.payload as Record<string, unknown>).orderId
        : undefined;
      const orderReferences = new Set([
        typeof job.relatedOrderId === "string" ? job.relatedOrderId : null,
        typeof payloadOrderId === "string" ? payloadOrderId : null,
      ].filter((value): value is string => value !== null));
      for (const orderId of orderReferences) {
        const jobIds = jobsByOrderId.get(orderId) ?? [];
        jobIds.push(jobId);
        jobsByOrderId.set(orderId, jobIds);
      }
    }
    const relatedJobsForOrders = (orderIds: readonly string[]): string[] =>
      [...new Set(orderIds.flatMap((orderId) => jobsByOrderId.get(orderId) ?? []))].sort();
    const lifecycleForOrders = (orderIds: readonly string[]): string | null => {
      const states = [...new Set(orderIds.flatMap((orderId) => {
        const order = ordersById.get(orderId);
        return typeof order?.status === "string" ? [order.status] : [];
      }))].sort();
      return states.length === 0 ? null : states.join(",");
    };
    const invalidReservation = (order: ReconciliationOrderRecord, reason: string): void => {
      const orderId = idString(order._id);
      const ownerId = validOwner(order.userId) ? order.userId : undefined;
      if (ownerId) reservationOwnersIncomplete.add(ownerId);
      const identity = identityKey(order);
      if (identity) reservationIdentitiesIncomplete.add(identity);
      addFinding({
        code: RECONCILIATION_FINDING_CODES.ORDER_RESERVATION_INVALID,
        severity: "error",
        category: "reservation",
        entityType: "order",
        entityIds: [idString(order._id)],
        ownerId,
        description: "An active conditional order has reservation data that cannot be safely reconciled.",
        evidence: { reason },
        assessment: "inconclusive",
        lifecycleState: typeof order.status === "string" ? order.status : "invalid",
        relatedJobIds: orderId ? jobsByOrderId.get(orderId) ?? [] : [],
        reservation: reservationContext(order),
        recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
      });
    };
    for (const order of orders) {
      const orderId = idString(order._id);
      if (!validOwner(order.userId)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.FINANCIAL_OWNER_ID_INVALID,
          category: "identity",
          entityType: "order",
          entityIds: [orderId],
          description: "Order has a missing or invalid owner identifier.",
          evidence: { ownerIdentifierValid: false },
          comparisonConclusive: true,
        });
      }
      if (!isCanonicalInstrumentIdentity(order)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.FINANCIAL_INSTRUMENT_IDENTITY_INVALID,
          category: "identity",
          entityType: "order",
          entityIds: [orderId],
          ownerId: order.userId,
          description: "Order exchange or symbol is invalid or not canonically normalized.",
          evidence: { exchangeValid: normalizedExchange(order.exchange) !== null },
        });
      }
      if (!isOrderFillStateConsistent(order.status, order.filledQuantity, order.quantity)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_FILL_STATE_INVALID,
          severity: "error",
          category: "order_trade",
          entityType: "order",
          entityIds: [orderId],
          ownerId: order.userId,
          description: "Order status and recorded fill quantities violate the supported fill-state invariant.",
          evidence: {
            status: typeof order.status === "string" ? order.status : "invalid",
            quantity: isPositiveSafeInteger(order.quantity) ? order.quantity : null,
            filledQuantity: isNonNegativeSafeInteger(order.filledQuantity) ? order.filledQuantity : null,
          },
          comparisonConclusive: true,
        });
      }
      if (order.status === "RECONCILIATION_REQUIRED") {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_RECONCILIATION_REQUIRED,
          severity: "error",
          category: "order_trade",
          entityType: "order",
          entityIds: [orderId],
          ownerId: order.userId,
          description: "Conditional order is held for manual financial reconciliation; this read-only scan does not authorize replay or reservation release.",
          evidence: {
            reconciliationTimestampValid: validDate(order.reconciliationRequiredAt),
          },
          assessment: "inconclusive",
          comparisonConclusive: false,
          lifecycleState: "RECONCILIATION_REQUIRED",
          relatedJobIds: orderId ? jobsByOrderId.get(orderId) ?? [] : [],
          reservation: reservationContext(order),
          recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
        });
      }

      if (!orderHasReservation(order) || order.bracketRole === "TAKE_PROFIT" || order.bracketRole === "STOP_LOSS") {
        continue;
      }
      if (order.orderType !== "LIMIT" && order.orderType !== "STOP_LOSS") {
        invalidReservation(order, "unsupported_active_order_type");
        continue;
      }
      if (!validOwner(order.userId) || !isPositiveSafeInteger(order.quantity)) {
        invalidReservation(order, "owner_or_quantity_invalid");
        continue;
      }
      if (order.orderType === "LIMIT" && order.side === "BUY") {
        if (!isPositiveSafeInteger(order.limitPricePaise)) {
          invalidReservation(order, "limit_price_invalid");
          continue;
        }
        const amount = BigInt(order.quantity) * BigInt(order.limitPricePaise);
        if (amount > MAX_SAFE_INTEGER_BIGINT) {
          invalidReservation(order, "cash_reservation_outside_safe_range");
          continue;
        }
        const total = (expectedReservedCashByOwner.get(order.userId) ?? 0n) + amount;
        if (total > MAX_SAFE_INTEGER_BIGINT) {
          invalidReservation(order, "aggregate_cash_reservation_outside_safe_range");
        }
        expectedReservedCashByOwner.set(
          order.userId,
          total,
        );
        continue;
      }
      if (
        (order.orderType === "LIMIT" || order.orderType === "STOP_LOSS") &&
        order.side === "SELL"
      ) {
        const identity = identityKey(order);
        if (!identity) {
          invalidReservation(order, "instrument_identity_invalid");
          continue;
        }
        const total =
          (expectedReservedSharesByIdentity.get(identity) ?? 0n) + BigInt(order.quantity);
        if (total > MAX_SAFE_INTEGER_BIGINT) {
          invalidReservation(order, "aggregate_share_reservation_outside_safe_range");
        }
        expectedReservedSharesByIdentity.set(identity, total);
        const orderIds = reservedShareOrderIdsByIdentity.get(identity) ?? [];
        if (orderId) orderIds.push(orderId);
        reservedShareOrderIdsByIdentity.set(identity, orderIds);
        continue;
      }
      invalidReservation(order, "side_not_supported_for_order_type");
    }

    for (const alert of alerts) {
      const alertId = idString(alert._id);
      if (alertId) alertsById.set(alertId.toLowerCase(), alert);
    }

    for (const job of backgroundJobs) {
      if (job.status !== "DEAD_LETTERED") continue;
      const jobId = idString(job._id);
      if (job.jobType === "ORDER_EVALUATION" || job.jobType === "ORDER_EXPIRY") {
        const relatedOrderId = typeof job.relatedOrderId === "string" ? job.relatedOrderId : null;
        const payloadOrderId = typeof job.payload === "object" && job.payload !== null && !Array.isArray(job.payload)
          ? (job.payload as Record<string, unknown>).orderId
          : undefined;
        if (typeof payloadOrderId === "string" && relatedOrderId !== null && payloadOrderId !== relatedOrderId) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_ORDER_JOB_REFERENCE_MISMATCH,
            severity: "error",
            category: "background_processing",
            entityType: "background_job",
            entityIds: [jobId],
            description: "A dead-lettered order job's payload and related-order references disagree.",
            evidence: {
              relatedOrderReferencePresent: true,
              payloadOrderReferencePresent: true,
              referencesMatch: false,
              lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
            },
            assessment: "inconclusive",
            comparisonConclusive: false,
            lifecycleState: null,
            relatedJobIds: jobId ? [jobId] : [],
            reservation: null,
            recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
          });
          continue;
        }
        const orderId = relatedOrderId ?? (typeof payloadOrderId === "string" ? payloadOrderId : null);
        const associatedOrder = orderId ? ordersById.get(orderId) : undefined;
        if (!associatedOrder) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_ORDER_JOB_WITHOUT_ORDER,
            severity: "error",
            category: "background_processing",
            entityType: "background_job",
            entityIds: [jobId],
            description: "A dead-lettered order job has no associated Order in the reconciliation scan.",
            evidence: {
              orderReferencePresent: orderId !== null,
              lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
              deadLetteredAtValid: validDate(job.deadLetteredAt),
            },
            assessment: "inconclusive",
            comparisonConclusive: false,
            lifecycleState: null,
            relatedJobIds: jobId ? [jobId] : [],
            reservation: null,
            recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
          });
        } else if (associatedOrder.status === "PENDING") {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_ORDER_JOB_WITH_PENDING_ORDER,
            severity: "error",
            category: "order_trade",
            entityType: "multiple",
            entityIds: [jobId, orderId],
            ownerId: associatedOrder.userId,
            description: "A dead-lettered order job is linked to a still-pending conditional order; inspect authoritative records before replay or reservation release.",
            evidence: {
              jobType: job.jobType,
              lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
              deadLetteredAtValid: validDate(job.deadLetteredAt),
            },
            assessment: "inconclusive",
            comparisonConclusive: false,
            lifecycleState: typeof associatedOrder.status === "string" ? associatedOrder.status : null,
            relatedJobIds: [...(jobId ? [jobId] : []), ...(jobsByOrderId.get(orderId) ?? [])],
            reservation: reservationContext(associatedOrder),
            recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
          });
        } else if (associatedOrder.status === "RECONCILIATION_REQUIRED") {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_ORDER_JOB_WITH_RECONCILIATION_REQUIRED_ORDER,
            severity: "error",
            category: "background_processing",
            entityType: "multiple",
            entityIds: [jobId, orderId],
            ownerId: associatedOrder.userId,
            description: "A dead-lettered order job is linked to an order already held for financial reconciliation.",
            evidence: {
              jobType: job.jobType,
              lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
              deadLetteredAtValid: validDate(job.deadLetteredAt),
            },
            assessment: "inconclusive",
            comparisonConclusive: false,
            lifecycleState: typeof associatedOrder.status === "string" ? associatedOrder.status : null,
            relatedJobIds: [...(jobId ? [jobId] : []), ...(jobsByOrderId.get(orderId) ?? [])],
            reservation: reservationContext(associatedOrder),
            recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
          });
        }
      } else if (job.jobType === "PRICE_ALERT_EVALUATION") {
        const alertId = priceAlertIdFromPayload(job.payload);
        const associatedAlert = alertId ? alertsById.get(alertId.toLowerCase()) : undefined;
        if (!associatedAlert) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_ALERT_JOB_WITHOUT_ALERT,
            severity: "error",
            category: "background_processing",
            entityType: "background_job",
            entityIds: [jobId],
            description: "A dead-lettered price-alert job has no valid associated alert in the scan.",
            evidence: {
              alertReferenceValid: alertId !== null,
              lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
              deadLetteredAtValid: validDate(job.deadLetteredAt),
            },
            assessment: "inconclusive",
            comparisonConclusive: false,
          });
        } else if (associatedAlert.status === "ACTIVE") {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_ALERT_JOB_WITH_ACTIVE_ALERT,
            severity: "error",
            category: "background_processing",
            entityType: "multiple",
            entityIds: [jobId, alertId],
            ownerId: associatedAlert.userId,
            description: "A dead-lettered price-alert evaluation is linked to an active alert; the missed event is not automatically replayed.",
            evidence: {
              alertStatus: "ACTIVE",
              lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
              deadLetteredAtValid: validDate(job.deadLetteredAt),
            },
            assessment: "inconclusive",
            comparisonConclusive: false,
          });
        }
      } else if (
        job.jobType === "MARKET_DATA_EVENT" &&
        (job.orderFanoutComplete !== true || job.alertFanoutComplete !== true)
      ) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.DEAD_LETTERED_MARKET_EVENT_WITH_INCOMPLETE_FANOUT,
          severity: "error",
          category: "background_processing",
          entityType: "background_job",
          entityIds: [jobId],
          description: "A durable market-data event was dead-lettered before all bounded fanout pages were acknowledged; no automatic replay is authorized.",
          evidence: {
            orderFanoutComplete: job.orderFanoutComplete === true,
            alertFanoutComplete: job.alertFanoutComplete === true,
            sourceEventIdPresent: typeof job.sourceEventId === "string" && job.sourceEventId.length > 0,
            lastErrorClass: typeof job.lastErrorClass === "string" ? job.lastErrorClass : null,
            deadLetteredAtValid: validDate(job.deadLetteredAt),
          },
          assessment: "inconclusive",
          comparisonConclusive: false,
        });
      }
    }

    const tradesByOrderId = new Map<string, ReconciliationTradeRecord[]>();
    const tradesByIdentity = new Map<string, ReconciliationTradeRecord[]>();
    for (const trade of trades) {
      const tradeId = idString(trade._id);
      const orderId = idString(trade.orderId);
      if (!validOwner(trade.userId)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.FINANCIAL_OWNER_ID_INVALID,
          category: "identity",
          entityType: "trade",
          entityIds: [tradeId],
          description: "Trade has a missing or invalid owner identifier.",
          evidence: { ownerIdentifierValid: false },
          comparisonConclusive: true,
        });
      }
      if (!isCanonicalInstrumentIdentity(trade)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.FINANCIAL_INSTRUMENT_IDENTITY_INVALID,
          category: "identity",
          entityType: "trade",
          entityIds: [tradeId],
          ownerId: trade.userId,
          description: "Trade exchange or symbol is invalid or not canonically normalized.",
          evidence: { exchangeValid: normalizedExchange(trade.exchange) !== null },
        });
      }
      if (orderId) {
        const orderTrades = tradesByOrderId.get(orderId) ?? [];
        orderTrades.push(trade);
        tradesByOrderId.set(orderId, orderTrades);
      }
      const tradeKey = identityKey(trade);
      if (tradeKey) {
        const identityTrades = tradesByIdentity.get(tradeKey) ?? [];
        identityTrades.push(trade);
        tradesByIdentity.set(tradeKey, identityTrades);
      }
    }

    for (const trade of trades) {
      const tradeId = idString(trade._id);
      const orderId = idString(trade.orderId);
      const order = orderId ? ordersById.get(orderId) : undefined;
      if (!order) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.TRADE_WITHOUT_ORDER,
          severity: "error",
          category: "order_trade",
          entityType: "trade",
          entityIds: [tradeId, orderId],
          ownerId: trade.userId,
          description: "Trade refers to an Order that is not present in the scanned records.",
          evidence: { orderReferencePresent: orderId !== null },
        });
        continue;
      }

      const orderOwner = validOwner(order.userId) ? order.userId : null;
      if (order.userId !== trade.userId) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_OWNER_MISMATCH,
          severity: "error",
          category: "order_trade",
          entityType: "multiple",
          entityIds: [idString(order._id), tradeId],
          ownerId: orderOwner,
          description: "Order and Trade owner identifiers differ.",
          evidence: { ownerIdentifiersMatch: false },
        });
      }
      if (identityKey(order) !== identityKey(trade)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_INSTRUMENT_MISMATCH,
          severity: "error",
          category: "order_trade",
          entityType: "multiple",
          entityIds: [idString(order._id), tradeId],
          ownerId: orderOwner,
          description: "Order and Trade exchange or symbol identities differ.",
          evidence: { instrumentIdentitiesMatch: false },
        });
      }
      if (order.side !== trade.side) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_SIDE_MISMATCH,
          severity: "error",
          category: "order_trade",
          entityType: "multiple",
          entityIds: [idString(order._id), tradeId],
          ownerId: orderOwner,
          description: "Order side differs from its Trade side.",
          evidence: {
            orderSide: typeof order.side === "string" ? order.side : "invalid",
            tradeSide: typeof trade.side === "string" ? trade.side : "invalid",
          },
        });
      }
      if (order.quantity !== trade.quantity) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_QUANTITY_MISMATCH,
          severity: "error",
          category: "order_trade",
          entityType: "multiple",
          entityIds: [idString(order._id), tradeId],
          ownerId: orderOwner,
          description: "Order quantity differs from its Trade quantity.",
          evidence: {
            orderQuantity: isPositiveSafeInteger(order.quantity) ? order.quantity : null,
            tradeQuantity: isPositiveSafeInteger(trade.quantity) ? trade.quantity : null,
          },
        });
      }
      if (trade.fillSequence !== 1) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_FILL_SEQUENCE_UNEXPECTED,
          category: "order_trade",
          entityType: "trade",
          entityIds: [idString(order._id), tradeId],
          ownerId: trade.userId,
          description: "Trade fill sequence differs from the current single-full-fill execution invariant.",
          evidence: { expectedFillSequence: 1, actualFillSequence: isPositiveSafeInteger(trade.fillSequence) ? trade.fillSequence : null },
        });
      }
      const executionPricePaise = order.execution?.executionPricePaise;
      if (executionPricePaise !== undefined && executionPricePaise !== trade.executionPricePaise) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_EXECUTION_PRICE_MISMATCH,
          category: "order_trade",
          entityType: "multiple",
          entityIds: [idString(order._id), tradeId],
          ownerId: orderOwner,
          description: "Order execution price differs from its Trade execution price.",
          evidence: {
            orderExecutionPricePaise: isPositiveSafeInteger(executionPricePaise) ? executionPricePaise : null,
            tradeExecutionPricePaise: isPositiveSafeInteger(trade.executionPricePaise) ? trade.executionPricePaise : null,
          },
        });
      }
    }

    for (const order of orders) {
      const orderId = idString(order._id);
      const orderTrades = orderId ? tradesByOrderId.get(orderId) ?? [] : [];
      if (order.status === "FILLED" && orderTrades.length === 0) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_FILLED_WITHOUT_TRADE,
          severity: "error",
          category: "order_trade",
          entityType: "order",
          entityIds: [orderId],
          ownerId: order.userId,
          description: "Filled Order has no corresponding Trade in the scan.",
          evidence: { status: "FILLED", tradeCount: 0 },
        });
      }
      if (orderTrades.length > 0 && orderTrades.length !== 1) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_TRADE_FILL_COUNT_UNEXPECTED,
          severity: "error",
          category: "order_trade",
          entityType: "order",
          entityIds: [orderId, ...orderTrades.map((item) => idString(item._id))],
          ownerId: order.userId,
          description: "Order has an unexpected number of Trade records for the current full-fill implementation.",
          evidence: { expectedTradeCount: 1, actualTradeCount: orderTrades.length },
        });
      }
      const tradesBySequence = new Map<number, ReconciliationTradeRecord[]>();
      for (const trade of orderTrades) {
        if (!isPositiveSafeInteger(trade.fillSequence)) continue;
        const sequenceTrades = tradesBySequence.get(trade.fillSequence) ?? [];
        sequenceTrades.push(trade);
        tradesBySequence.set(trade.fillSequence, sequenceTrades);
      }
      for (const [fillSequence, sequenceTrades] of tradesBySequence) {
        if (sequenceTrades.length < 2) continue;
        addFinding({
          code: RECONCILIATION_FINDING_CODES.TRADE_DUPLICATE_FILL_SEQUENCE,
          severity: "error",
          category: "order_trade",
          entityType: "multiple",
          entityIds: [orderId, ...sequenceTrades.map((item) => idString(item._id))],
          ownerId: order.userId,
          description: "Multiple Trade records share the same fill sequence for one Order.",
          evidence: { fillSequence, tradeCount: sequenceTrades.length },
        });
      }
      if (orderTrades.length > 0 && order.status !== "FILLED") {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_STATUS_INCONSISTENT_WITH_TRADES,
          severity: "error",
          category: "order_trade",
          entityType: "order",
          entityIds: [orderId, ...orderTrades.map((item) => idString(item._id))],
          ownerId: order.userId,
          description: "Trade records exist for an Order whose status is not FILLED.",
          evidence: {
            status: typeof order.status === "string" ? order.status : "invalid",
            tradeCount: orderTrades.length,
          },
        });
      }
      if (orderTrades.length > 0 && orderTrades.every((item) => isPositiveSafeInteger(item.quantity))) {
        const tradeQuantity = orderTrades.reduce((total, item) => total + (item.quantity as number), 0);
        if (isNonNegativeSafeInteger(order.filledQuantity) && tradeQuantity !== order.filledQuantity) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.ORDER_STATUS_INCONSISTENT_WITH_TRADES,
            severity: "error",
            category: "order_trade",
            entityType: "order",
            entityIds: [orderId, ...orderTrades.map((item) => idString(item._id))],
            ownerId: order.userId,
            description: "Aggregate Trade quantity differs from the Order filled quantity.",
            evidence: { aggregateTradeQuantity: tradeQuantity, filledQuantity: order.filledQuantity },
          });
        }
      }
    }

    const claimsById = new Map<string, ReconciliationIdempotencyRecord>();
    for (const claim of claims) {
      const claimId = idString(claim._id);
      if (claimId) claimsById.set(claimId.toLowerCase(), claim);
      if (!validOwner(claim.userId)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.FINANCIAL_OWNER_ID_INVALID,
          category: "identity",
          entityType: "idempotency_claim",
          entityIds: [claimId],
          description: "Idempotency claim has a missing or invalid owner identifier.",
          evidence: { ownerIdentifierValid: false },
          comparisonConclusive: true,
        });
      }
    }

    const ordersByClaimId = new Map<string, ReconciliationOrderRecord[]>();
    for (const order of orders) {
      const orderId = idString(order._id);
      const claimId = idString(order.idempotencyRecordId);
      if (!claimId) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_IDEMPOTENCY_CLAIM_MISSING,
          category: "idempotency",
          entityType: "order",
          entityIds: [orderId],
          ownerId: order.userId,
          description: "Order has no idempotency claim reference; older or incomplete records require review.",
          evidence: { claimReferencePresent: false },
          assessment: "inconclusive",
        });
        continue;
      }
      const key = claimId.toLowerCase();
      const claim = claimsById.get(key);
      if (!claim) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.ORDER_IDEMPOTENCY_CLAIM_MISSING,
          severity: "error",
          category: "idempotency",
          entityType: "order",
          entityIds: [orderId, claimId],
          ownerId: order.userId,
          description: "Order refers to an idempotency claim that is absent from the scan.",
          evidence: { claimReferencePresent: true },
        });
        continue;
      }
      const associatedOrders = ordersByClaimId.get(key) ?? [];
      associatedOrders.push(order);
      ordersByClaimId.set(key, associatedOrders);
      if (claim.userId !== order.userId) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_ORDER_OWNER_MISMATCH,
          severity: "error",
          category: "idempotency",
          entityType: "multiple",
          entityIds: [claimId, orderId],
          ownerId: order.userId,
          description: "Order owner differs from the owner recorded on its idempotency claim.",
          evidence: { ownerIdentifiersMatch: false },
        });
      }
    }

    const claimsByResultReference = new Map<string, ReconciliationIdempotencyRecord[]>();
    for (const claim of claims) {
      const claimId = idString(claim._id);
      const associatedOrders = claimId ? ordersByClaimId.get(claimId.toLowerCase()) ?? [] : [];
      if (associatedOrders.length > 1) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_DUPLICATE_ORDER_ASSOCIATION,
          severity: "error",
          category: "idempotency",
          entityType: "multiple",
          entityIds: [claimId, ...associatedOrders.map((order) => idString(order._id))],
          ownerId: claim.userId,
          description: "One idempotency claim is associated with multiple Orders.",
          evidence: { associatedOrderCount: associatedOrders.length },
        });
      }

      const status = claim.status;
      const resultReference = typeof claim.resultReference === "string" ? claim.resultReference : null;
      const referencedClaims = resultReference ? claimsByResultReference.get(resultReference) ?? [] : [];
      if (status === "completed" && resultReference) {
        referencedClaims.push(claim);
        claimsByResultReference.set(resultReference, referencedClaims);
      }
      const stateFieldsConsistent =
        status === "in_progress"
          ? claim.resultReference === undefined && claim.rejectionCode === undefined && claim.finalizedAt == null
          : status === "completed"
            ? typeof resultReference === "string" && claim.rejectionCode === undefined && validDate(claim.finalizedAt)
            : status === "rejected"
              ? typeof claim.rejectionCode === "string" && resultReference === null && validDate(claim.finalizedAt)
              : status === "uncertain"
                ? (claim.resultReference === undefined || claim.resultReference === null) &&
                  (claim.rejectionCode === undefined || claim.rejectionCode === null) &&
                  (claim.leaseExpiresAt === undefined || claim.leaseExpiresAt === null) &&
                  (claim.finalizedAt === undefined || claim.finalizedAt === null)
                : false;
      if (!stateFieldsConsistent) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_STATE_FIELDS_INCONSISTENT,
          severity: "error",
          category: "idempotency",
          entityType: "idempotency_claim",
          entityIds: [claimId],
          ownerId: claim.userId,
          description: "Idempotency claim state and its finalization fields are inconsistent.",
          evidence: { status: typeof status === "string" ? status : "invalid" },
          comparisonConclusive: true,
        });
      }

      const associatedOrder = associatedOrders[0];
      if (status === "completed") {
        const referencedOrder = resultReference ? ordersById.get(resultReference) : undefined;
        if (
          !resultReference ||
          !referencedOrder ||
          !associatedOrder ||
          idString(associatedOrder._id) !== resultReference ||
          associatedOrder.status !== "FILLED"
        ) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_COMPLETED_ASSOCIATION_INCONSISTENT,
            severity: "error",
            category: "idempotency",
            entityType: "idempotency_claim",
            entityIds: [claimId, resultReference, idString(associatedOrder?._id)],
            ownerId: claim.userId,
            description: "Completed claim does not consistently reference its filled Order.",
            evidence: {
              resultReferencePresent: resultReference !== null,
              referencedOrderPresent: referencedOrder !== undefined,
              associatedOrderPresent: associatedOrder !== undefined,
              associatedOrderFilled: associatedOrder?.status === "FILLED",
            },
            assessment: "inconclusive",
          });
        }
      } else if (status === "rejected" && associatedOrder) {
        if (associatedOrder.status !== "REJECTED" || associatedOrder.rejectionCode !== claim.rejectionCode) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_REJECTED_ASSOCIATION_INCONSISTENT,
            severity: "error",
            category: "idempotency",
            entityType: "multiple",
            entityIds: [claimId, idString(associatedOrder._id)],
            ownerId: claim.userId,
            description: "Rejected claim is associated with an Order in an unexpected state.",
            evidence: {
              orderStatus: typeof associatedOrder.status === "string" ? associatedOrder.status : "invalid",
              rejectionCodesMatch: associatedOrder.rejectionCode === claim.rejectionCode,
            },
            assessment: "inconclusive",
          });
        }
      } else if (status === "in_progress") {
        if (associatedOrder && (
          associatedOrder.status === "FILLED" ||
          associatedOrder.status === "REJECTED" ||
          (idString(associatedOrder._id) && (tradesByOrderId.get(idString(associatedOrder._id)!)?.length ?? 0) > 0)
        )) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_IN_PROGRESS_WITH_EXECUTION,
            severity: "error",
            category: "idempotency",
            entityType: "multiple",
            entityIds: [claimId, idString(associatedOrder._id)],
            ownerId: claim.userId,
            description: "In-progress claim has an associated finalized Order or Trade evidence.",
            evidence: {
              orderStatus: typeof associatedOrder.status === "string" ? associatedOrder.status : "invalid",
              associatedTradeCount: tradesByOrderId.get(idString(associatedOrder._id)!)?.length ?? 0,
            },
            assessment: "inconclusive",
          });
        } else if (!associatedOrder) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_IN_PROGRESS_WITHOUT_ORDER,
            category: "idempotency",
            entityType: "idempotency_claim",
            entityIds: [claimId],
            ownerId: claim.userId,
            description: "In-progress claim has no associated Order; this may represent an interrupted request.",
            evidence: { associatedOrderPresent: false },
            assessment: "inconclusive",
          });
        }
      } else if (status === "uncertain") {
        const associatedOrderId = idString(associatedOrder?._id);
        const associatedTrades = associatedOrderId ? tradesByOrderId.get(associatedOrderId) ?? [] : [];
        addFinding({
          code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_UNCERTAIN_REQUIRES_MANUAL_REVIEW,
          severity: "error",
          category: "idempotency",
          entityType: associatedOrder ? "multiple" : "idempotency_claim",
          entityIds: [claimId, associatedOrderId, ...associatedTrades.map((trade) => idString(trade._id))],
          ownerId: claim.userId,
          description: "Uncertain financial outcome must be reconciled against authoritative Order, Trade, reservation, and portfolio records; this scan does not authorize replay or mutation.",
          evidence: {
            associatedOrderPresent: associatedOrder !== undefined,
            associatedOrderStatus: typeof associatedOrder?.status === "string" ? associatedOrder.status : null,
            associatedTradeCount: associatedTrades.length,
          },
          assessment: "inconclusive",
          comparisonConclusive: false,
          lifecycleState: typeof associatedOrder?.status === "string" ? associatedOrder.status : null,
          relatedJobIds: associatedOrderId ? jobsByOrderId.get(associatedOrderId) ?? [] : [],
          reservation: reservationContext(associatedOrder),
          recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
        });
      }
    }
    for (const [resultReference, referencedClaims] of claimsByResultReference) {
      if (referencedClaims.length > 1) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.IDEMPOTENCY_DUPLICATE_RESULT_REFERENCE,
          severity: "error",
          category: "idempotency",
          entityType: "multiple",
          entityIds: [resultReference, ...referencedClaims.map((claim) => idString(claim._id))],
          description: "Multiple completed claims reference the same Order result.",
          evidence: { claimCount: referencedClaims.length },
        });
      }
    }

    const positionsByIdentity = new Map<string, ReconciliationPositionRecord[]>();
    const validPositions = new Set<ReconciliationPositionRecord>();
    for (const position of positions) {
      const positionId = idString(position._id);
      const key = identityKey(position);
      const invalidFields = [
        ...(!validOwner(position.userId) ? ["userId"] : []),
        ...(!isCanonicalInstrumentIdentity(position) ? ["exchange_or_symbol"] : []),
      ];
      if (invalidFields.length > 0) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_IDENTITY_INVALID,
          severity: "error",
          category: "identity",
          entityType: "position",
          entityIds: [positionId],
          ownerId: position.userId,
          description: "Position has invalid or non-canonical identity fields.",
          evidence: { invalidFields: invalidFields.join(",") },
          comparisonConclusive: true,
        });
      } else {
        validPositions.add(position);
      }
      if (key) {
        const identityPositions = positionsByIdentity.get(key) ?? [];
        identityPositions.push(position);
        positionsByIdentity.set(key, identityPositions);
      }
      if (!isPositiveSafeInteger(position.quantity)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_QUANTITY_INVALID,
          severity: "error",
          category: "position_quantity",
          entityType: "position",
          entityIds: [positionId],
          ownerId: position.userId,
          description: "Position quantity is not a positive safe integer.",
          evidence: { quantityValid: false },
          comparisonConclusive: true,
        });
      }
      if (!isNonNegativeSafeInteger(position.reservedQuantity) ||
        (isPositiveSafeInteger(position.quantity) && (position.reservedQuantity as number) > position.quantity)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_RESERVED_QUANTITY_INVALID,
          severity: "error",
          category: "reservation",
          entityType: "position",
          entityIds: [positionId],
          ownerId: position.userId,
          description: "Position reserved quantity is missing, invalid, or exceeds its whole-share quantity.",
          evidence: {
            quantityValid: isPositiveSafeInteger(position.quantity),
            reservedQuantityValid: isNonNegativeSafeInteger(position.reservedQuantity) &&
              (!isPositiveSafeInteger(position.quantity) || (position.reservedQuantity as number) <= position.quantity),
          },
          assessment: "inconclusive",
        });
      }
    }
    for (const [key, identityPositions] of positionsByIdentity) {
      if (identityPositions.length > 1) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_DUPLICATE_IDENTITY,
          severity: "error",
          category: "identity",
          entityType: "position",
          entityIds: identityPositions.map((position) => idString(position._id)),
          ownerId: identityPositions[0]?.userId,
          description: "Multiple Positions normalize to the same user, exchange, and symbol identity.",
          evidence: { positionCount: identityPositions.length, identityKey: key.replaceAll("\u0000", ":") },
          comparisonConclusive: true,
        });
      }
    }

    const positionComparisonTrusted = (position: ReconciliationPositionRecord, relevantTrades: readonly ReconciliationTradeRecord[]) => {
      if (
        !validPositions.has(position) ||
        !isPositiveSafeInteger(position.quantity) ||
        !validDate(position.createdAt) ||
        relevantTrades.length === 0
      ) return false;
      return relevantTrades.every((trade) => {
        const orderId = idString(trade.orderId);
        const order = orderId ? ordersById.get(orderId) : undefined;
        const orderTrades = orderId ? tradesByOrderId.get(orderId) ?? [] : [];
        return order !== undefined && hasExpectedTradeForOrder(order, trade, orderTrades.length);
      });
    };
    for (const [key, identityPositions] of positionsByIdentity) {
      if (identityPositions.length !== 1) continue;
      const position = identityPositions[0]!;
      const positionId = idString(position._id);
      const identityTrades = tradesByIdentity.get(key) ?? [];
      const positionCreatedAt = validDate(position.createdAt) ? position.createdAt : null;
      const timestampsValid = identityTrades.every((trade) => validDate(trade.createdAt));
      const relevantTrades = positionCreatedAt && timestampsValid
        ? identityTrades.filter((trade) => (trade.createdAt as Date).getTime() >= positionCreatedAt.getTime())
        : [];
      if (!positionComparisonTrusted(position, relevantTrades)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_QUANTITY_UNRECONCILABLE,
          category: "position_quantity",
          entityType: "position",
          entityIds: [positionId],
          ownerId: position.userId,
          description: "Position quantity cannot be compared because a reliable post-creation Trade history is unavailable.",
          evidence: {
            positionCreatedAtValid: validDate(position.createdAt),
            relevantTradeCount: relevantTrades.length,
            tradeTimestampsValid: timestampsValid,
          },
          assessment: "unreconcilable",
        });
        continue;
      }
      const netQuantity = relevantTrades.reduce((net, trade) =>
        net + (trade.side === "BUY" ? BigInt(trade.quantity as number) : -BigInt(trade.quantity as number)), 0n);
      if (netQuantity !== BigInt(position.quantity as number)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_QUANTITY_MISMATCH,
          severity: "error",
          category: "position_quantity",
          entityType: "position",
          entityIds: [positionId, ...relevantTrades.map((trade) => idString(trade._id))],
          ownerId: position.userId,
          description: "Persisted Position quantity differs from net BUY/SELL Trade quantity since Position creation.",
          evidence: {
            persistedQuantity: position.quantity as number,
            tradeNetQuantity: Number(netQuantity),
            tradeCount: relevantTrades.length,
          },
        });
      }
    }

    const comparedReservationIdentities = new Set<string>();
    for (const [identity, identityPositions] of positionsByIdentity) {
      comparedReservationIdentities.add(identity);
      if (identityPositions.length !== 1) continue;
      const position = identityPositions[0]!;
      const positionId = idString(position._id);
      if (!isNonNegativeSafeInteger(position.reservedQuantity) ||
        (isPositiveSafeInteger(position.quantity) && position.reservedQuantity > position.quantity)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_RESERVED_SHARES_UNRECONCILABLE,
          category: "reservation",
          entityType: "position",
          entityIds: [positionId],
          ownerId: position.userId,
          description: "Reserved shares cannot be compared because the persisted Position reservation is invalid.",
          evidence: { reservedQuantityValid: false },
          assessment: "unreconcilable",
        });
        continue;
      }
      if (reservationOwnersIncomplete.has(String(position.userId)) ||
        reservationIdentitiesIncomplete.has(identity)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_RESERVED_SHARES_UNRECONCILABLE,
          category: "reservation",
          entityType: "position",
          entityIds: [positionId, ...(reservedShareOrderIdsByIdentity.get(identity) ?? [])],
          ownerId: position.userId,
          description: "Reserved shares cannot be compared because an active order reservation is invalid or incomplete.",
          evidence: { activeOrderReservationsComplete: false },
          assessment: "inconclusive",
        });
        continue;
      }
      const expected = expectedReservedSharesByIdentity.get(identity) ?? 0n;
      if (expected !== BigInt(position.reservedQuantity)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_RESERVED_SHARES_MISMATCH,
          severity: "error",
          category: "reservation",
          entityType: "multiple",
          entityIds: [positionId, ...(reservedShareOrderIdsByIdentity.get(identity) ?? [])],
          ownerId: position.userId,
          description: "Persisted reserved shares differ from active conditional SELL-order reservations.",
          evidence: {
            expectedReservedQuantity: Number(expected),
            actualReservedQuantity: position.reservedQuantity,
          },
          lifecycleState: lifecycleForOrders(reservedShareOrderIdsByIdentity.get(identity) ?? []),
          relatedJobIds: relatedJobsForOrders(reservedShareOrderIdsByIdentity.get(identity) ?? []),
          reservation: {
            kind: "shares",
            amountPaise: null,
            quantity: position.reservedQuantity,
            state: "retained",
          },
          recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
        });
      }
    }
    for (const [identity, expected] of expectedReservedSharesByIdentity) {
      if (comparedReservationIdentities.has(identity)) continue;
      const [ownerId, exchange, symbol] = identity.split("\u0000");
      const orderIds = reservedShareOrderIdsByIdentity.get(identity) ?? [];
      addFinding({
        code: RECONCILIATION_FINDING_CODES.POSITION_RESERVED_SHARES_MISMATCH,
        severity: "error",
        category: "reservation",
        entityType: "multiple",
        entityIds: orderIds,
        ownerId,
        description: "Active conditional SELL orders reserve shares for an instrument with no persisted Position.",
        evidence: {
          exchange: exchange ?? null,
          symbol: symbol ?? null,
          expectedReservedQuantity: expected <= MAX_SAFE_INTEGER_BIGINT ? Number(expected) : null,
          actualReservedQuantity: 0,
        },
        assessment: expected > MAX_SAFE_INTEGER_BIGINT || reservationOwnersIncomplete.has(ownerId ?? "")
          ? "inconclusive"
          : "detected",
        comparisonConclusive:
          expected <= MAX_SAFE_INTEGER_BIGINT && !reservationOwnersIncomplete.has(ownerId ?? ""),
        lifecycleState: lifecycleForOrders(orderIds),
        relatedJobIds: relatedJobsForOrders(orderIds),
        reservation: {
          kind: "shares",
          amountPaise: null,
          quantity: null,
          state: "retained",
        },
        recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
      });
    }

    for (const [key, identityTrades] of tradesByIdentity) {
      if (positionsByIdentity.has(key)) continue;
      if (identityTrades.some((trade) => !validDate(trade.createdAt))) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_QUANTITY_UNRECONCILABLE,
          category: "position_quantity",
          entityType: "trade",
          entityIds: identityTrades.map((trade) => idString(trade._id)),
          ownerId: identityTrades[0]?.userId,
          description: "Trade history has invalid timestamps and cannot establish net quantity for a missing Position.",
          evidence: { tradeCount: identityTrades.length, timestampsValid: false },
          assessment: "unreconcilable",
        });
        continue;
      }
      const allTradesTrusted = identityTrades.every((trade) => {
        const orderId = idString(trade.orderId);
        const order = orderId ? ordersById.get(orderId) : undefined;
        const orderTrades = orderId ? tradesByOrderId.get(orderId) ?? [] : [];
        return order !== undefined && hasExpectedTradeForOrder(order, trade, orderTrades.length);
      });
      if (!allTradesTrusted) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_QUANTITY_UNRECONCILABLE,
          category: "position_quantity",
          entityType: "trade",
          entityIds: identityTrades.map((trade) => idString(trade._id)),
          ownerId: identityTrades[0]?.userId,
          description: "Trade history is not sufficiently consistent to compare with a missing Position.",
          evidence: { tradeCount: identityTrades.length, orderAssociationsTrusted: false },
          assessment: "unreconcilable",
        });
        continue;
      }
      const netQuantity = identityTrades.reduce((net, trade) =>
        net + (trade.side === "BUY" ? BigInt(trade.quantity as number) : -BigInt(trade.quantity as number)), 0n);
      if (netQuantity !== 0n) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.POSITION_MISSING_FOR_TRADE_NET,
          severity: "error",
          category: "position_quantity",
          entityType: "trade",
          entityIds: identityTrades.map((trade) => idString(trade._id)),
          ownerId: identityTrades[0]?.userId,
          description: "Net Trade quantity is non-zero but no Position exists for that identity.",
          evidence: { tradeNetQuantity: Number(netQuantity), tradeCount: identityTrades.length },
        });
      }
    }

    const portfoliosByOwner = new Map<string, ReconciliationPortfolioRecord[]>();
    for (const portfolio of portfolios) {
      const portfolioId = idString(portfolio._id);
      if (!validOwner(portfolio.userId)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.FINANCIAL_OWNER_ID_INVALID,
          category: "identity",
          entityType: "portfolio",
          entityIds: [portfolioId],
          description: "Portfolio has a missing or invalid owner identifier.",
          evidence: { ownerIdentifierValid: false },
          comparisonConclusive: true,
        });
        continue;
      }
      const userPortfolios = portfoliosByOwner.get(portfolio.userId) ?? [];
      userPortfolios.push(portfolio);
      portfoliosByOwner.set(portfolio.userId, userPortfolios);
    }
    for (const [ownerId, ownerPortfolios] of portfoliosByOwner) {
      if (ownerPortfolios.length > 1) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.PORTFOLIO_DUPLICATE_OWNER,
          severity: "error",
          category: "identity",
          entityType: "portfolio",
          entityIds: ownerPortfolios.map((portfolio) => idString(portfolio._id)),
          ownerId,
          description: "Multiple Portfolio records share an owner despite the one-portfolio-per-owner invariant.",
          evidence: { portfolioCount: ownerPortfolios.length },
          comparisonConclusive: true,
        });
        continue;
      }
      const portfolio = ownerPortfolios[0]!;
      const portfolioId = idString(portfolio._id);
      const baseline = portfolio.createdAt;
      let historyReason: string | null = null;
      if (!validDate(baseline)) historyReason = "opening_timestamp_unavailable";
      else if (portfolio.lastResetAt !== null) historyReason = "cash_reset_history_unavailable";
      else if (portfolio.currency !== "INR") historyReason = "unsupported_currency";
      else if (
        !isNonNegativeSafeInteger(portfolio.availableCashPaise) ||
        !isNonNegativeSafeInteger(portfolio.reservedCashPaise) ||
        !Number.isSafeInteger((portfolio.availableCashPaise as number) + (portfolio.reservedCashPaise as number))
      ) historyReason = "invalid_portfolio_cash";

      const ownerOrders = orders.filter((order) => order.userId === ownerId);
      const ownerTrades = trades.filter((trade) => trade.userId === ownerId);
      if (!historyReason && validDate(baseline)) {
        if ([...ownerOrders, ...ownerTrades].some((record) => !validDate(record.createdAt))) {
          historyReason = "financial_record_timestamp_unavailable";
        } else if ([...ownerOrders, ...ownerTrades].some((record) => (record.createdAt as Date).getTime() < baseline.getTime())) {
          historyReason = "records_precede_portfolio_opening_baseline";
        }
      }

      let expectedCash = BigInt(STARTING_CASH_PAISE);
      if (!historyReason) {
        for (const order of ownerOrders) {
          const orderId = idString(order._id);
          const orderTrades = orderId ? tradesByOrderId.get(orderId) ?? [] : [];
          if (order.status === "FILLED" && orderTrades.length !== 1) {
            historyReason = "filled_order_trade_history_incomplete";
            break;
          }
          if (orderTrades.length > 0 && (
            order.status !== "FILLED" ||
            !hasExpectedTradeForOrder(order, orderTrades[0]!, orderTrades.length)
          )) {
            historyReason = "order_trade_execution_evidence_inconsistent";
            break;
          }
        }
      }
      if (!historyReason) {
        for (const trade of ownerTrades) {
          const orderId = idString(trade.orderId);
          const order = orderId ? ordersById.get(orderId) : undefined;
          const orderTrades = orderId ? tradesByOrderId.get(orderId) ?? [] : [];
          if (!order || !hasExpectedTradeForOrder(order, trade, orderTrades.length)) {
            historyReason = "trade_order_association_inconsistent";
            break;
          }
          const cashDelta = BigInt(trade.grossValuePaise as number) * (trade.side === "BUY" ? -1n : 1n);
          expectedCash += cashDelta;
        }
      }
      if (!historyReason && (expectedCash < 0n || expectedCash > MAX_SAFE_INTEGER_BIGINT)) {
        historyReason = "derived_cash_outside_safe_range";
      }

      if (historyReason) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.PORTFOLIO_CASH_UNRECONCILABLE,
          category: "portfolio_cash",
          entityType: "portfolio",
          entityIds: [portfolioId],
          ownerId,
          description: "Portfolio cash cannot be compared because its opening balance or complete authoritative BUY/SELL history is unavailable.",
          evidence: { reason: historyReason },
          assessment: "unreconcilable",
        });
      } else if (
        expectedCash !==
        BigInt(portfolio.availableCashPaise as number) + BigInt(portfolio.reservedCashPaise as number)
      ) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.PORTFOLIO_CASH_MISMATCH,
          severity: "error",
          category: "portfolio_cash",
          entityType: "portfolio",
          entityIds: [portfolioId],
          ownerId,
          description: "Available and reserved portfolio cash combined differs from the initialized balance adjusted by recorded BUY/SELL Trade values.",
          evidence: {
            expectedTotalCashPaise: Number(expectedCash),
            actualAvailableCashPaise: portfolio.availableCashPaise as number,
            actualReservedCashPaise: portfolio.reservedCashPaise as number,
            actualTotalCashPaise:
              (portfolio.availableCashPaise as number) + (portfolio.reservedCashPaise as number),
            openingCashPaise: STARTING_CASH_PAISE,
            tradeCount: ownerTrades.length,
          },
        });
      }

      if (
        !isNonNegativeSafeInteger(portfolio.reservedCashPaise) ||
        !Number.isSafeInteger((portfolio.availableCashPaise as number) + (portfolio.reservedCashPaise as number))
      ) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.PORTFOLIO_RESERVED_CASH_UNRECONCILABLE,
          severity: "error",
          category: "reservation",
          entityType: "portfolio",
          entityIds: [portfolioId],
          ownerId,
          description: "Reserved cash cannot be compared because the persisted portfolio cash state is invalid.",
          evidence: { reservedCashValid: isNonNegativeSafeInteger(portfolio.reservedCashPaise) },
          assessment: "unreconcilable",
        });
      } else if (reservationOwnersIncomplete.has(ownerId)) {
        addFinding({
          code: RECONCILIATION_FINDING_CODES.PORTFOLIO_RESERVED_CASH_UNRECONCILABLE,
          category: "reservation",
          entityType: "portfolio",
          entityIds: [
            portfolioId,
            ...orders.filter((order) => order.userId === ownerId && orderHasReservation(order))
              .map((order) => idString(order._id)),
          ],
          ownerId,
          description: "Reserved cash cannot be compared because an active order reservation is invalid or incomplete.",
          evidence: { activeOrderReservationsComplete: false },
          assessment: "inconclusive",
        });
      } else {
        const expectedReservedCash = expectedReservedCashByOwner.get(ownerId) ?? 0n;
        if (expectedReservedCash !== BigInt(portfolio.reservedCashPaise)) {
          addFinding({
            code: RECONCILIATION_FINDING_CODES.PORTFOLIO_RESERVED_CASH_MISMATCH,
            severity: "error",
            category: "reservation",
            entityType: "portfolio",
            entityIds: [
              portfolioId,
              ...orders.filter((order) => order.userId === ownerId && orderHasReservation(order))
                .map((order) => idString(order._id)),
            ],
            ownerId,
            description: "Persisted reserved cash differs from active conditional BUY-order reservations.",
            evidence: {
              expectedReservedCashPaise:
                expectedReservedCash <= MAX_SAFE_INTEGER_BIGINT ? Number(expectedReservedCash) : null,
              actualReservedCashPaise: portfolio.reservedCashPaise,
            },
            lifecycleState: lifecycleForOrders(orders
              .filter((order) => order.userId === ownerId && orderHasReservation(order))
              .map((order) => idString(order._id))
              .filter((value): value is string => value !== null)),
            relatedJobIds: relatedJobsForOrders(orders
              .filter((order) => order.userId === ownerId && orderHasReservation(order))
              .map((order) => idString(order._id))
              .filter((value): value is string => value !== null)),
            reservation: {
              kind: "cash",
              amountPaise: isNonNegativeSafeInteger(portfolio.reservedCashPaise)
                ? portfolio.reservedCashPaise
                : null,
              quantity: null,
              state: "retained",
            },
            recoveryEvidenceNeeded: RECOVERY_EVIDENCE_NEEDED,
          });
        }
      }
    }

    for (const [ownerId, expectedReservedCash] of expectedReservedCashByOwner) {
      if (portfoliosByOwner.has(ownerId)) continue;
      addFinding({
        code: RECONCILIATION_FINDING_CODES.PORTFOLIO_RESERVED_CASH_UNRECONCILABLE,
        severity: "error",
        category: "reservation",
        entityType: "order",
        entityIds: orders.filter((order) => order.userId === ownerId && orderHasReservation(order))
          .map((order) => idString(order._id)),
        ownerId,
        description: "Active conditional BUY orders reserve cash for an owner with no persisted portfolio.",
        evidence: { expectedReservedCashPaise: Number(expectedReservedCash), portfolioPresent: false },
        assessment: "inconclusive",
      });
    }

    const completedAt = dependencies.now();
    if (!validDate(completedAt)) throw new TypeError("Reconciliation clock must return a valid Date.");
    return {
      startedAt: new Date(startedAt.getTime()),
      completedAt: new Date(completedAt.getTime()),
      consistency: {
        mode: "potentially_non_atomic",
        atomicSnapshot: false,
        details: NON_ATOMIC_SCAN_DETAILS,
      },
      findings: sortFindings(findings),
    };
  };
}

const defaultDependencies: ReconciliationDependencies = {
  isConnected: isDatabaseConnected,
  findPortfolios: () => Portfolio.find({}).lean().exec(),
  findOrders: () => Order.find({}).lean().exec(),
  findTrades: () => Trade.find({}).lean().exec(),
  findPositions: () => Position.find({}).lean().exec(),
  findIdempotencyRecords: () => OrderIdempotencyRecordModel.find({}).lean().exec(),
  findBackgroundJobs: () => BackgroundJob.find({
    jobType: { $in: ["ORDER_EVALUATION", "ORDER_EXPIRY", "PRICE_ALERT_EVALUATION", "MARKET_DATA_EVENT"] },
    status: { $in: ["PENDING", "PROCESSING", "RETRY_SCHEDULED", "DEAD_LETTERED"] },
  }).lean().exec(),
  findPriceAlerts: () => PriceAlert.find({}).lean().exec(),
  now: () => new Date(),
};

/** Read-only dry-run scan. It never connects to MongoDB or performs writes. */
export const runTradingReconciliation = createTradingReconciliationService(defaultDependencies);
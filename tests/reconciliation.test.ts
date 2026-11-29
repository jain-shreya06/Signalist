import assert from "node:assert/strict";
import test from "node:test";
import { STARTING_CASH_PAISE } from "../server/src/services/portfolio-initialization.service.ts";
import {
  createTradingReconciliationService,
  RECONCILIATION_FINDING_CODES as CODES,
  ReconciliationUnavailableError,
  type ReconciliationIdempotencyRecord,
  type ReconciliationBackgroundJobRecord,
  type ReconciliationPriceAlertRecord,
  type ReconciliationOrderRecord,
  type ReconciliationPortfolioRecord,
  type ReconciliationPositionRecord,
  type ReconciliationTradeRecord,
} from "../server/src/services/reconciliation.service.ts";

const OWNER = "auth-user-1";
const OTHER_OWNER = "auth-user-2";
const PORTFOLIO_CREATED_AT = new Date("2026-01-01T00:00:00.000Z");
const POSITION_CREATED_AT = new Date("2026-01-02T00:00:00.000Z");
const TRADE_CREATED_AT = new Date("2026-01-02T00:00:01.000Z");
const DETECTED_AT = new Date("2026-01-03T00:00:00.000Z");

function makePortfolio(overrides: Partial<ReconciliationPortfolioRecord> = {}): ReconciliationPortfolioRecord {
  return {
    _id: "portfolio-1",
    userId: OWNER,
    currency: "INR",
    availableCashPaise: STARTING_CASH_PAISE - 3_000,
    reservedCashPaise: 0,
    lastResetAt: null,
    createdAt: PORTFOLIO_CREATED_AT,
    ...overrides,
  };
}

function makeOrder(overrides: Partial<ReconciliationOrderRecord> = {}): ReconciliationOrderRecord {
  return {
    _id: "order-1",
    userId: OWNER,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    quantity: 3,
    filledQuantity: 3,
    status: "FILLED",
    execution: { executionPricePaise: 1_000 },
    idempotencyRecordId: "claim-1",
    createdAt: TRADE_CREATED_AT,
    ...overrides,
  };
}

function makeTrade(overrides: Partial<ReconciliationTradeRecord> = {}): ReconciliationTradeRecord {
  return {
    _id: "trade-1",
    orderId: "order-1",
    userId: OWNER,
    exchange: "NSE",
    symbol: "RELIANCE",
    side: "BUY",
    quantity: 3,
    fillSequence: 1,
    executionPricePaise: 1_000,
    grossValuePaise: 3_000,
    createdAt: TRADE_CREATED_AT,
    ...overrides,
  };
}

function makePosition(overrides: Partial<ReconciliationPositionRecord> = {}): ReconciliationPositionRecord {
  return {
    _id: "position-1",
    userId: OWNER,
    exchange: "NSE",
    symbol: "RELIANCE",
    quantity: 3,
    reservedQuantity: 0,
    createdAt: POSITION_CREATED_AT,
    ...overrides,
  };
}

function makeClaim(overrides: Partial<ReconciliationIdempotencyRecord> = {}): ReconciliationIdempotencyRecord {
  return {
    _id: "claim-1",
    userId: OWNER,
    status: "completed",
    resultReference: "order-1",
    finalizedAt: TRADE_CREATED_AT,
    createdAt: PORTFOLIO_CREATED_AT,
    ...overrides,
  };
}

function cleanRecords() {
  return {
    portfolios: [makePortfolio()],
    orders: [makeOrder()],
    trades: [makeTrade()],
    positions: [makePosition()],
    claims: [makeClaim()],
    backgroundJobs: [] as ReconciliationBackgroundJobRecord[],
    alerts: [] as ReconciliationPriceAlertRecord[],
  };
}

function createFixture(
  records: Omit<ReturnType<typeof cleanRecords>, "backgroundJobs" | "alerts"> & {
    backgroundJobs?: ReconciliationBackgroundJobRecord[];
    alerts?: ReconciliationPriceAlertRecord[];
  } = cleanRecords(),
  options: { connected?: boolean } = {},
) {
  const dependencies = {
    isConnected: () => options.connected ?? true,
    findPortfolios: async () => records.portfolios,
    findOrders: async () => records.orders,
    findTrades: async () => records.trades,
    findPositions: async () => records.positions,
    findIdempotencyRecords: async () => records.claims,
    findBackgroundJobs: async () => records.backgroundJobs ?? [],
    findPriceAlerts: async () => records.alerts ?? [],
    now: () => new Date(DETECTED_AT),
  };
  return { records, scan: createTradingReconciliationService(dependencies) };
}

function findingsFor<TCode extends string>(
  report: Awaited<ReturnType<ReturnType<typeof createTradingReconciliationService>>>,
  code: TCode,
) {
  return report.findings.filter((finding) => finding.code === code);
}

test("clean records reconcile and report the scan as potentially non-atomic", async () => {
  const report = await createFixture().scan();

  assert.deepEqual(report.findings, []);
  assert.equal(report.consistency.mode, "potentially_non_atomic");
  assert.equal(report.consistency.atomicSnapshot, false);
  assert.match(report.consistency.details, /concurrent trading/);
  assert.equal(report.startedAt.toISOString(), DETECTED_AT.toISOString());
  assert.equal(report.completedAt.toISOString(), DETECTED_AT.toISOString());
});

test("reports a filled Order without a Trade and an orphaned Trade", async () => {
  const missingTrade = await createFixture({ ...cleanRecords(), trades: [] }).scan();
  assert.equal(findingsFor(missingTrade, CODES.ORDER_FILLED_WITHOUT_TRADE).length, 1);

  const orphanedTrade = await createFixture({
    portfolios: [],
    orders: [],
    trades: [makeTrade({ orderId: "missing-order" })],
    positions: [],
    claims: [],
  }).scan();
  assert.equal(findingsFor(orphanedTrade, CODES.TRADE_WITHOUT_ORDER).length, 1);
});

test("detects owner, instrument, side, quantity, fill-sequence, and execution-price mismatches", async () => {
  const report = await createFixture({
    ...cleanRecords(),
    trades: [makeTrade({
      userId: OTHER_OWNER,
      exchange: "BSE",
      symbol: "TCS",
      side: "SELL",
      quantity: 4,
      fillSequence: 2,
      executionPricePaise: 2_000,
      grossValuePaise: 8_000,
    })],
  }).scan();

  for (const code of [
    CODES.ORDER_TRADE_OWNER_MISMATCH,
    CODES.ORDER_TRADE_INSTRUMENT_MISMATCH,
    CODES.ORDER_TRADE_SIDE_MISMATCH,
    CODES.ORDER_TRADE_QUANTITY_MISMATCH,
    CODES.ORDER_TRADE_FILL_SEQUENCE_UNEXPECTED,
    CODES.ORDER_TRADE_EXECUTION_PRICE_MISMATCH,
  ]) assert.ok(findingsFor(report, code).length > 0, code);
});

test("detects duplicate Trade fills and Trades attached to an unexpected Order state", async () => {
  const duplicate = makeTrade({ _id: "trade-2" });
  const duplicateReport = await createFixture({ ...cleanRecords(), trades: [makeTrade(), duplicate] }).scan();
  assert.ok(findingsFor(duplicateReport, CODES.TRADE_DUPLICATE_FILL_SEQUENCE).length > 0);
  assert.equal(findingsFor(duplicateReport, CODES.ORDER_TRADE_FILL_COUNT_UNEXPECTED).length, 1);

  const statusReport = await createFixture({
    ...cleanRecords(),
    orders: [makeOrder({ status: "CANCELLED", filledQuantity: 0 })],
  }).scan();
  assert.ok(findingsFor(statusReport, CODES.ORDER_STATUS_INCONSISTENT_WITH_TRADES).length > 0);
});

test("compares Position quantity against trusted Trades since Position creation", async () => {
  const records = cleanRecords();
  records.positions = [makePosition({ quantity: 4 })];
  const report = await createFixture(records).scan();
  const mismatch = findingsFor(report, CODES.POSITION_QUANTITY_MISMATCH);

  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0]?.assessment, "detected");
  assert.equal(mismatch[0]?.comparisonConclusive, false);
  assert.equal(mismatch[0]?.evidence.tradeNetQuantity, 3);
});

test("marks Position and cash comparisons unreconcilable when history is incomplete", async () => {
  const report = await createFixture({
    ...cleanRecords(),
    trades: [],
    portfolios: [makePortfolio({ lastResetAt: DETECTED_AT })],
  }).scan();

  assert.equal(findingsFor(report, CODES.POSITION_QUANTITY_UNRECONCILABLE)[0]?.assessment, "unreconcilable");
  assert.equal(findingsFor(report, CODES.PORTFOLIO_CASH_UNRECONCILABLE)[0]?.assessment, "unreconcilable");
  assert.equal(findingsFor(report, CODES.ORDER_FILLED_WITHOUT_TRADE).length, 1);
});

test("compares portfolio cash only from the known opening balance and complete execution records", async () => {
  const wrongCash = await createFixture({
    ...cleanRecords(),
    portfolios: [makePortfolio({ availableCashPaise: STARTING_CASH_PAISE })],
  }).scan();
  const mismatch = findingsFor(wrongCash, CODES.PORTFOLIO_CASH_MISMATCH);

  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0]?.evidence.expectedAvailableCashPaise, STARTING_CASH_PAISE - 3_000);

  const unreliableHistory = await createFixture({
    ...cleanRecords(),
    portfolios: [makePortfolio({ createdAt: new Date("2026-01-04T00:00:00.000Z") })],
  }).scan();
  assert.equal(findingsFor(unreliableHistory, CODES.PORTFOLIO_CASH_UNRECONCILABLE)[0]?.assessment, "unreconcilable");
});

test("reports non-zero Trade net without a Position and duplicate or invalid Position identities", async () => {
  const noPosition = await createFixture({ ...cleanRecords(), positions: [] }).scan();
  assert.equal(findingsFor(noPosition, CODES.POSITION_MISSING_FOR_TRADE_NET).length, 1);

  const duplicatesAndInvalid = await createFixture({
    ...cleanRecords(),
    positions: [
      makePosition(),
      makePosition({ _id: "position-2" }),
      makePosition({ _id: "position-invalid", symbol: "INVALID/SYMBOL" }),
    ],
  }).scan();
  assert.equal(findingsFor(duplicatesAndInvalid, CODES.POSITION_DUPLICATE_IDENTITY).length, 1);
  assert.equal(findingsFor(duplicatesAndInvalid, CODES.POSITION_IDENTITY_INVALID).length, 1);
});

test("does not classify a rejected claim without an Order as inconsistent", async () => {
  const report = await createFixture({
    portfolios: [],
    orders: [],
    trades: [],
    positions: [],
    claims: [makeClaim({
      status: "rejected",
      resultReference: undefined,
      rejectionCode: "market_closed",
      finalizedAt: DETECTED_AT,
    })],
  }).scan();

  assert.equal(findingsFor(report, CODES.IDEMPOTENCY_REJECTED_ASSOCIATION_INCONSISTENT).length, 0);
  assert.equal(findingsFor(report, CODES.IDEMPOTENCY_COMPLETED_ASSOCIATION_INCONSISTENT).length, 0);
});

test("marks missing in-progress and inconsistent completed claim associations for manual review", async () => {
  const inProgressRecords = {
    portfolios: [],
    orders: [],
    trades: [],
    positions: [],
    claims: [makeClaim({ status: "in_progress", resultReference: undefined, finalizedAt: null })],
  };
  const inProgress = await createFixture(inProgressRecords).scan();
  const missingAssociation = findingsFor(inProgress, CODES.IDEMPOTENCY_IN_PROGRESS_WITHOUT_ORDER)[0];
  assert.equal(missingAssociation?.assessment, "inconclusive");
  assert.equal(missingAssociation?.manualReviewRecommended, true);

  const completed = await createFixture({
    ...cleanRecords(),
    claims: [makeClaim({ resultReference: "different-order" })],
  }).scan();
  assert.equal(
    findingsFor(completed, CODES.IDEMPOTENCY_COMPLETED_ASSOCIATION_INCONSISTENT)[0]?.assessment,
    "inconclusive",
  );
});

test("detects missing, duplicate, and financially finalized idempotency associations", async () => {
  const missingClaim = await createFixture({
    ...cleanRecords(),
    orders: [makeOrder({ idempotencyRecordId: undefined })],
    claims: [],
  }).scan();
  assert.equal(
    findingsFor(missingClaim, CODES.ORDER_IDEMPOTENCY_CLAIM_MISSING)[0]?.assessment,
    "inconclusive",
  );

  const duplicateAssociation = await createFixture({
    ...cleanRecords(),
    orders: [makeOrder(), makeOrder({ _id: "order-2", status: "PENDING", filledQuantity: 0 })],
  }).scan();
  assert.equal(findingsFor(duplicateAssociation, CODES.IDEMPOTENCY_DUPLICATE_ORDER_ASSOCIATION).length, 1);

  const inProgressExecution = await createFixture({
    ...cleanRecords(),
    claims: [makeClaim({ status: "in_progress", resultReference: undefined, finalizedAt: null })],
  }).scan();
  assert.equal(
    findingsFor(inProgressExecution, CODES.IDEMPOTENCY_IN_PROGRESS_WITH_EXECUTION)[0]?.assessment,
    "inconclusive",
  );
});

test("keeps uncertain idempotency outcomes inconclusive and explicitly requires manual review", async () => {
  const report = await createFixture({
    ...cleanRecords(),
    claims: [makeClaim({
      status: "uncertain",
      resultReference: undefined,
      rejectionCode: undefined,
      leaseExpiresAt: null,
      finalizedAt: null,
    })],
  }).scan();
  const finding = findingsFor(report, CODES.IDEMPOTENCY_UNCERTAIN_REQUIRES_MANUAL_REVIEW)[0];

  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.comparisonConclusive, false);
  assert.equal(finding?.manualReviewRecommended, true);
  assert.equal(finding?.evidence.associatedOrderPresent, true);
  assert.equal(finding?.evidence.associatedTradeCount, 1);
  assert.equal(finding?.lifecycleState, "FILLED");
  assert.deepEqual(finding?.recoveryEvidenceNeeded?.length, 5);
  assert.equal(findingsFor(report, CODES.IDEMPOTENCY_STATE_FIELDS_INCONSISTENT).length, 0);
});

test("reports reconciliation-held conditional orders without treating them as resolved", async () => {
  const report = await createFixture({
    portfolios: [],
    orders: [makeOrder({
      status: "RECONCILIATION_REQUIRED",
      filledQuantity: 0,
      execution: undefined,
      idempotencyRecordId: undefined,
      reconciliationRequiredAt: DETECTED_AT,
      orderType: "LIMIT",
      limitPricePaise: 1_000,
    })],
    trades: [],
    positions: [],
    claims: [],
    backgroundJobs: [{
      _id: "job-1",
      jobType: "ORDER_EVALUATION",
      status: "DEAD_LETTERED",
      relatedOrderId: "order-1",
      payload: { orderId: "order-1" },
    }],
  }).scan();
  const finding = findingsFor(report, CODES.ORDER_RECONCILIATION_REQUIRED)[0];

  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.comparisonConclusive, false);
  assert.equal(finding?.evidence.reconciliationTimestampValid, true);
  assert.equal(finding?.lifecycleState, "RECONCILIATION_REQUIRED");
  assert.equal(finding?.reservation?.amountPaise, 3_000);
  assert.equal(finding?.reservation?.state, "retained");
  assert.deepEqual(finding?.relatedJobIds, ["job-1"]);
  assert.ok(finding?.recoveryEvidenceNeeded?.length);
});

test("reports dead-lettered order jobs whose order is missing", async () => {
  const report = await createFixture({
    portfolios: [],
    orders: [],
    trades: [],
    positions: [],
    claims: [],
    backgroundJobs: [{
      _id: "job-missing-order",
      jobType: "ORDER_EVALUATION",
      status: "DEAD_LETTERED",
      relatedOrderId: "0123456789abcdef01234567",
      lastErrorClass: "financial_outcome_unknown",
      deadLetteredAt: DETECTED_AT,
    }],
  }).scan();

  const finding = findingsFor(report, CODES.DEAD_LETTERED_ORDER_JOB_WITHOUT_ORDER)[0];
  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.evidence.orderReferencePresent, true);
});

test("reports mismatched order references in a dead-lettered job", async () => {
  const report = await createFixture({
    portfolios: [],
    orders: [],
    trades: [],
    positions: [],
    claims: [],
    backgroundJobs: [{
      _id: "job-mismatched-order",
      jobType: "ORDER_EVALUATION",
      status: "DEAD_LETTERED",
      relatedOrderId: "0123456789abcdef01234567",
      payload: { orderId: "abcdefabcdefabcdefabcdef", event: {} },
      lastErrorClass: "financial_outcome_unknown",
      deadLetteredAt: DETECTED_AT,
    }],
  }).scan();

  const finding = findingsFor(report, CODES.DEAD_LETTERED_ORDER_JOB_REFERENCE_MISMATCH)[0];
  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.evidence.referencesMatch, false);
});

test("flags dead-lettered conditional jobs whose order remains pending", async () => {
  const report = await createFixture({
    portfolios: [],
    orders: [makeOrder({
      status: "PENDING",
      filledQuantity: 0,
      execution: undefined,
      idempotencyRecordId: undefined,
    })],
    trades: [],
    positions: [],
    claims: [],
    backgroundJobs: [{
      _id: "job-1",
      jobType: "ORDER_EVALUATION",
      status: "DEAD_LETTERED",
      relatedOrderId: "order-1",
      lastErrorClass: "business_rule_failure",
      deadLetteredAt: DETECTED_AT,
    }],
  }).scan();
  const finding = findingsFor(report, CODES.DEAD_LETTERED_ORDER_JOB_WITH_PENDING_ORDER)[0];

  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.evidence.jobType, "ORDER_EVALUATION");
  assert.equal(finding?.evidence.lastErrorClass, "business_rule_failure");
});

test("reports dead-lettered alert work while its alert remains active", async () => {
  const alertId = "0123456789abcdef01234567";
  const report = await createFixture({
    portfolios: [],
    orders: [],
    trades: [],
    positions: [],
    claims: [],
    alerts: [{ _id: alertId, userId: OWNER, status: "ACTIVE" }],
    backgroundJobs: [{
      _id: "job-alert",
      jobType: "PRICE_ALERT_EVALUATION",
      status: "DEAD_LETTERED",
      payload: { alertId, event: {} },
      lastErrorClass: "retry_exhausted",
      deadLetteredAt: DETECTED_AT,
    }],
  }).scan();
  const finding = findingsFor(report, CODES.DEAD_LETTERED_ALERT_JOB_WITH_ACTIVE_ALERT)[0];

  assert.equal(finding?.ownerId, OWNER);
  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.entityIds.includes(alertId), true);
});

test("reports dead-lettered market events that did not finish bounded fanout", async () => {
  const report = await createFixture({
    portfolios: [],
    orders: [],
    trades: [],
    positions: [],
    claims: [],
    backgroundJobs: [{
      _id: "job-market-event",
      jobType: "MARKET_DATA_EVENT",
      status: "DEAD_LETTERED",
      sourceEventId: "provider-event-1",
      orderFanoutComplete: false,
      alertFanoutComplete: true,
      lastErrorClass: "retry_exhausted",
      deadLetteredAt: DETECTED_AT,
    }],
  }).scan();
  const finding = findingsFor(report, CODES.DEAD_LETTERED_MARKET_EVENT_WITH_INCOMPLETE_FANOUT)[0];

  assert.equal(finding?.assessment, "inconclusive");
  assert.equal(finding?.evidence.orderFanoutComplete, false);
  assert.equal(finding?.evidence.alertFanoutComplete, true);
});

test("reconciles reserved cash separately from total cash and active BUY reservations", async () => {
  const report = await createFixture({
    portfolios: [makePortfolio({
      availableCashPaise: STARTING_CASH_PAISE - 4_000,
      reservedCashPaise: 1_000,
    })],
    orders: [
      makeOrder(),
      makeOrder({
        _id: "order-pending-buy",
        side: "BUY",
        orderType: "LIMIT",
        quantity: 1,
        filledQuantity: 0,
        limitPricePaise: 1_000,
        status: "PENDING",
        execution: undefined,
        idempotencyRecordId: undefined,
      }),
    ],
    trades: [makeTrade()],
    positions: [makePosition()],
    claims: [makeClaim()],
  }).scan();

  assert.equal(findingsFor(report, CODES.PORTFOLIO_CASH_MISMATCH).length, 0);
  assert.equal(findingsFor(report, CODES.PORTFOLIO_RESERVED_CASH_MISMATCH).length, 0);
});

test("detects reserved-share totals that differ from active SELL orders", async () => {
  const report = await createFixture({
    ...cleanRecords(),
    positions: [makePosition({ reservedQuantity: 1 })],
    orders: [
      makeOrder(),
      makeOrder({
        _id: "order-pending-sell",
        side: "SELL",
        orderType: "LIMIT",
        quantity: 2,
        filledQuantity: 0,
        limitPricePaise: 1_500,
        status: "PENDING",
        execution: undefined,
        idempotencyRecordId: undefined,
      }),
    ],
  }).scan();

  assert.equal(findingsFor(report, CODES.POSITION_RESERVED_SHARES_MISMATCH).length, 1);
});

test("findings are stable, timestamped, minimized, and scans do not mutate fixture records", async () => {
  const records = {
    ...cleanRecords(),
    claims: [makeClaim({ status: "in_progress", resultReference: undefined, finalizedAt: null })],
  };
  const before = structuredClone(records);
  const report = await createFixture(records).scan();

  assert.deepEqual(records, before);
  assert.ok(report.findings.length > 0);
  assert.ok(report.findings.every((finding) => finding.detectedAt.toISOString() === DETECTED_AT.toISOString()));
  assert.deepEqual(
    report.findings.map((finding) => finding.code),
    [...report.findings.map((finding) => finding.code)].sort(),
  );
  assert.ok(report.findings.every((finding) => finding.manualReviewRecommended));
  assert.ok(report.findings.every((finding) => !("idempotencyKey" in finding.evidence)));
});

test("requires an existing database connection and never connects on behalf of the caller", async () => {
  const fixture = createFixture(cleanRecords(), { connected: false });

  await assert.rejects(fixture.scan(), ReconciliationUnavailableError);
});

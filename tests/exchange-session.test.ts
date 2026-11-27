import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateExchangeSessionState,
  INDIAN_EXCHANGE_TIME_ZONE,
  unavailableExchangeSessionCalendar,
} from "../server/src/domain/exchange-session.ts";

const TRADING_DATE = "2026-01-05";
const OPENS_AT = new Date("2026-01-05T03:45:00.000Z");
const CLOSES_AT = new Date("2026-01-05T10:00:00.000Z");

function session(
  currentSession: string = "regular_continuous",
  exchange: "NSE" | "BSE" = "NSE",
): unknown {
  return {
    status: "known",
    exchange,
    timeZone: INDIAN_EXCHANGE_TIME_ZONE,
    tradingDate: TRADING_DATE,
    tradingDay: true,
    regularSession: { opensAt: OPENS_AT, closesAt: CLOSES_AT },
    currentSession,
  };
}

test("regular continuous session includes 09:15 opening and excludes 15:30 closing", () => {
  const atOpen = evaluateExchangeSessionState("NSE", OPENS_AT, session());
  assert.equal(atOpen.eligible, true);

  const during = evaluateExchangeSessionState(
    "NSE",
    new Date("2026-01-05T04:00:00.000Z"),
    session(),
  );
  assert.equal(during.eligible, true);

  const atClose = evaluateExchangeSessionState("NSE", CLOSES_AT, session("closed"));
  assert.deepEqual(atClose, { eligible: false, reason: "market_closed" });
});

test("pre-open, post-market and outside regular hours are rejected", () => {
  const beforeOpen = new Date("2026-01-05T03:44:59.999Z");
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", beforeOpen, session("pre_open")),
    { eligible: false, reason: "market_closed" },
  );

  const afterClose = new Date("2026-01-05T10:00:00.001Z");
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", afterClose, session("post_market")),
    { eligible: false, reason: "market_closed" },
  );

  const beforeOpenButMisclassified = new Date("2026-01-05T03:44:59.999Z");
  assert.deepEqual(
    evaluateExchangeSessionState(
      "NSE",
      beforeOpenButMisclassified,
      session("regular_continuous"),
    ),
    { eligible: false, reason: "market_closed" },
    "a regular-session label cannot make an instant before the open eligible",
  );
});

test("weekends and exchange holidays are non-trading days", () => {
  const weekend = evaluateExchangeSessionState("NSE", new Date("2026-01-03T04:00:00.000Z"), {
    status: "known",
    exchange: "NSE",
    timeZone: INDIAN_EXCHANGE_TIME_ZONE,
    tradingDate: "2026-01-03",
    tradingDay: false,
    closureReason: "weekend",
  });
  assert.deepEqual(weekend, { eligible: false, reason: "non_trading_day" });

  const holiday = evaluateExchangeSessionState("BSE", new Date("2026-01-26T04:00:00.000Z"), {
    status: "known",
    exchange: "BSE",
    timeZone: INDIAN_EXCHANGE_TIME_ZONE,
    tradingDate: "2026-01-26",
    tradingDay: false,
    closureReason: "holiday",
  });
  assert.deepEqual(holiday, { eligible: false, reason: "non_trading_day" });
});

test("unknown, malformed and exceptional session evidence fails closed", () => {
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, { status: "unknown" }),
    { eligible: false, reason: "session_unknown" },
  );
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, {
      status: "known", exchange: "NSE", timeZone: "UTC", tradingDate: TRADING_DATE,
      tradingDay: true, regularSession: { opensAt: OPENS_AT, closesAt: CLOSES_AT },
      currentSession: "regular_continuous",
    }),
    { eligible: false, reason: "session_unknown" },
  );
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, {
      status: "known", exchange: "NSE", timeZone: INDIAN_EXCHANGE_TIME_ZONE,
      tradingDate: TRADING_DATE, tradingDay: false,
    }),
    { eligible: false, reason: "session_unknown" },
    "a closed date without an explicit calendar reason is unknown",
  );
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, session("auction")),
    { eligible: false, reason: "session_not_eligible" },
  );
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, session("special")),
    { eligible: false, reason: "session_not_eligible" },
  );
});

test("NSE and BSE session identity are independently validated", () => {
  const bseResult = evaluateExchangeSessionState("BSE", OPENS_AT, session("regular_continuous", "BSE"));
  assert.equal(bseResult.eligible, true);
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, session("regular_continuous", "BSE")),
    { eligible: false, reason: "session_unknown" },
  );
});

test("invalid instants, date mismatches and invalid session windows fail closed", () => {
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", new Date(Number.NaN), session()),
    { eligible: false, reason: "session_unknown" },
  );
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", new Date("2026-01-06T04:00:00.000Z"), session()),
    { eligible: false, reason: "session_unknown" },
  );
  assert.deepEqual(
    evaluateExchangeSessionState("NSE", OPENS_AT, {
      status: "known", exchange: "NSE", timeZone: INDIAN_EXCHANGE_TIME_ZONE,
      tradingDate: TRADING_DATE, tradingDay: true,
      regularSession: { opensAt: CLOSES_AT, closesAt: OPENS_AT },
      currentSession: "regular_continuous",
    }),
    { eligible: false, reason: "session_unknown" },
  );
});

test("default calendar explicitly returns unknown", async () => {
  assert.deepEqual(
    await unavailableExchangeSessionCalendar.resolveSession("NSE", OPENS_AT),
    { status: "unknown" },
  );
});
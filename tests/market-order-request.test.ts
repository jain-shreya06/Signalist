import assert from "node:assert/strict";
import test from "node:test";
import { validateMarketOrderRequest } from "../server/src/domain/market-order-request.ts";
import type { ValidatedMarketOrderRequest } from "../server/src/domain/trading.types.js";

const VALID_REQUEST = {
  exchange: "NSE",
  symbol: "RELIANCE",
  side: "BUY",
  orderType: "MARKET",
  quantity: 5,
};

function validationResult(overrides: Record<string, unknown> = {}) {
  return validateMarketOrderRequest({ ...VALID_REQUEST, ...overrides });
}

test("accepts canonical NSE and BSE BUY and SELL market requests", () => {
  for (const exchange of ["NSE", "BSE"] as const) {
    for (const side of ["BUY", "SELL"] as const) {
      const result = validateMarketOrderRequest({ ...VALID_REQUEST, exchange, side });
      assert.equal(result.success, true);
      if (!result.success) continue;
      assert.deepEqual(result.request, {
        exchange,
        symbol: "RELIANCE",
        side,
        orderType: "MARKET",
        quantity: 5,
      } satisfies ValidatedMarketOrderRequest);
      assert.deepEqual(Object.keys(result.request).sort(), [
        "exchange",
        "orderType",
        "quantity",
        "side",
        "symbol",
      ]);
      assert.equal(Object.isFrozen(result.request), true);
    }
  }
});

test("normalizes exchange, symbol, side and order type using trading conventions", () => {
  const result = validateMarketOrderRequest({
    exchange: " nse ",
    symbol: " reliance ",
    side: " buy ",
    orderType: " market ",
    quantity: 1,
  });

  assert.deepEqual(result, {
    success: true,
    request: {
      exchange: "NSE",
      symbol: "RELIANCE",
      side: "BUY",
      orderType: "MARKET",
      quantity: 1,
    },
  });
});

test("rejects non-object, array, and non-plain request shapes", () => {
  for (const value of [null, undefined, "request", 1, [], new Date()]) {
    assert.deepEqual(validateMarketOrderRequest(value), {
      success: false,
      error: "invalid_request_shape",
    });
  }
});

test("rejects each missing required business field", () => {
  for (const field of ["exchange", "symbol", "side", "orderType", "quantity"] as const) {
    const request = { ...VALID_REQUEST } as Record<string, unknown>;
    delete request[field];
    assert.deepEqual(validateMarketOrderRequest(request), {
      success: false,
      error: "missing_required_field",
      field,
    });
  }
});

test("rejects unsupported exchanges without inferring an exchange from the symbol", () => {
  for (const exchange of ["NYSE", "", 1, null]) {
    assert.deepEqual(validationResult({ exchange }), {
      success: false,
      error: "unsupported_exchange",
      field: "exchange",
    });
  }
  assert.deepEqual(validateMarketOrderRequest({
    symbol: "RELIANCE",
    side: "BUY",
    orderType: "MARKET",
    quantity: 1,
  }), {
    success: false,
    error: "missing_required_field",
    field: "exchange",
  });
});

test("rejects missing, blank, malformed and non-string symbols", () => {
  for (const symbol of ["", "  \t", "RELIANCE/USER", "TOO-LONG-".repeat(4), 123, null]) {
    assert.deepEqual(validationResult({ symbol }), {
      success: false,
      error: "invalid_symbol",
      field: "symbol",
    });
  }
  assert.deepEqual(validationResult({ symbol: undefined }), {
    success: false,
    error: "invalid_symbol",
    field: "symbol",
  });
});

test("rejects unsupported or incorrectly typed sides", () => {
  for (const side of ["HOLD", "", 1, null, undefined]) {
    assert.deepEqual(validationResult({ side }), {
      success: false,
      error: "unsupported_side",
      field: "side",
    });
  }
});

test("accepts only MARKET order type and never coerces another order type", () => {
  for (const orderType of ["LIMIT", "STOP_MARKET", "STOP_LIMIT", "", 1, null, undefined]) {
    assert.deepEqual(validationResult({ orderType }), {
      success: false,
      error: "unsupported_order_type",
      field: "orderType",
    });
  }
});

test("requires positive whole-share safe-integer quantities", () => {
  for (const quantity of [0, -1, 1.5, "5", Number.NaN, Number.POSITIVE_INFINITY, null, true]) {
    assert.deepEqual(validationResult({ quantity }), {
      success: false,
      error: "invalid_quantity",
      field: "quantity",
    });
  }
  assert.deepEqual(validationResult({ quantity: undefined }), {
    success: false,
    error: "invalid_quantity",
    field: "quantity",
  });
  assert.deepEqual(validationResult({ quantity: Number.MAX_SAFE_INTEGER + 1 }), {
    success: false,
    error: "unsafe_quantity",
    field: "quantity",
  });
  assert.equal(validationResult({ quantity: Number.MAX_SAFE_INTEGER }).success, true);
});

test("rejects client-controlled identity, execution, financial and unknown properties", () => {
  const forbiddenFields = [
    "userId",
    "portfolioId",
    "price",
    "executionPrice",
    "lastTradedPrice",
    "providerId",
    "providerAt",
    "fetchedAt",
    "filledQuantity",
    "remainingQuantity",
    "status",
    "grossValue",
    "grossValuePaise",
    "currency",
    "availableCash",
    "availableCashPaise",
    "reservedCash",
    "reservedCashPaise",
    "orderId",
    "tradeId",
    "positionId",
    "idempotencyKey",
    "clientControlledField",
  ];

  for (const field of forbiddenFields) {
    assert.deepEqual(validationResult({ [field]: "client-value" }), {
      success: false,
      error: "unexpected_field",
      field,
    });
  }
});

test("rejects symbol-keyed properties that cannot be represented by the JSON contract", () => {
  const request = { ...VALID_REQUEST, [Symbol("extra")]: true };
  assert.deepEqual(validateMarketOrderRequest(request), {
    success: false,
    error: "invalid_request_shape",
  });
});
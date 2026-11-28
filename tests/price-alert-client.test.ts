import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import {
  createPriceAlertsApi,
  parsePriceAlert,
  PriceAlertApiError,
} from "../client/src/price-alerts/price-alerts-api.ts";
import { PriceAlertsPage } from "../client/src/price-alerts/price-alerts-page.tsx";

const ALERT = {
  id: "64b000000000000000000001",
  exchange: "BSE",
  symbol: "500325",
  instrumentKey: "BSE:500325",
  condition: "BELOW",
  thresholdPaise: 1_500,
  label: "Review",
  status: "ACTIVE",
  createdAt: "2026-03-01T10:00:00.000Z",
  updatedAt: "2026-03-01T10:00:00.000Z",
  triggeredAt: null,
  triggeredPricePaise: null,
};

test("price alert client validates exchange-aware identity and trigger metadata consistency", () => {
  assert.equal(parsePriceAlert(ALERT)?.instrumentKey, "BSE:500325");
  assert.equal(parsePriceAlert({ ...ALERT, instrumentKey: "NSE:500325" }), null);
  assert.equal(parsePriceAlert({ ...ALERT, triggeredPricePaise: 1_600 }), null);
  assert.equal(parsePriceAlert({ ...ALERT, status: "TRIGGERED" }), null);
  assert.equal(parsePriceAlert({
    ...ALERT,
    status: "TRIGGERED",
    triggeredAt: "2026-03-01T10:01:00.000Z",
    triggeredPricePaise: 1_400,
  })?.triggeredPricePaise, 1_400);
  assert.equal(parsePriceAlert({ ...ALERT, userId: "should-not-be-public" }), null);
});

test("price alert API uses authenticated no-store requests and user-scoped idempotency header", async () => {
  let url = "";
  let init: RequestInit | undefined;
  const api = createPriceAlertsApi(async (input, requestInit) => {
    url = String(input);
    init = requestInit;
    return new Response(JSON.stringify({ alert: ALERT, replayed: false }), { status: 201 });
  });
  const result = await api.create({ exchange: "BSE", symbol: "500325", condition: "BELOW", thresholdPaise: 1_500 }, "price-alert-client-0001");
  assert.equal(result.alert.instrumentKey, "BSE:500325");
  assert.equal(result.replayed, false);
  assert.equal(url, "/api/price-alerts");
  assert.equal(init?.method, "POST");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.equal(new Headers(init?.headers).get("idempotency-key"), "price-alert-client-0001");
  assert.deepEqual(JSON.parse(String(init?.body)), {
    exchange: "BSE",
    symbol: "500325",
    condition: "BELOW",
    thresholdPaise: 1_500,
  });
});

test("price alert API paginates results, performs lifecycle operations, and surfaces safe errors", async () => {
  const requests: Array<{ url: string; method: string | undefined }> = [];
  const api = createPriceAlertsApi(async (input, init) => {
    requests.push({ url: String(input), method: init?.method });
    if (String(input).endsWith("/disable")) return new Response(JSON.stringify({ alert: { ...ALERT, status: "DISABLED" } }), { status: 200 });
    return new Response(JSON.stringify({
      alerts: [ALERT],
      pagination: { page: 2, pageSize: 20, totalItems: 21, totalPages: 2 },
    }), { status: 200 });
  });
  const page = await api.list(2, { exchange: "BSE", status: "ACTIVE", symbol: " 500325 " });
  assert.equal(page.totalPages, 2);
  assert.equal(new URL(requests[0]!.url, "https://signalist.test").searchParams.get("symbol"), "500325");
  const disabled = await api.disable(ALERT.id);
  assert.equal(disabled.status, "DISABLED");

  const failingApi = createPriceAlertsApi(async () => new Response(JSON.stringify({ error: "invalid_price_alert_transition" }), { status: 409 }));
  await assert.rejects(() => failingApi.enable(ALERT.id), (error: unknown) => error instanceof PriceAlertApiError && error.code === "invalid_price_alert_transition");
});

test("price alerts page states the monitoring boundary and keeps configuration controls distinct from history", () => {
  const markup = renderToStaticMarkup(createElement(PriceAlertsPage));
  assert.match(markup, /Price Alerts/);
  assert.match(markup, /not monitored against market prices yet/);
  assert.match(markup, /Threshold \(INR\)/);
  assert.match(markup, /Exchange/);
  assert.doesNotMatch(markup, /current price|live quote|price is monitored/i);
});

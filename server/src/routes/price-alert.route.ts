import type { Request, RequestHandler, Response } from "express";
import type { PriceAlert } from "../domain/price-alert.js";
import type { PriceAlertService, PriceAlertServiceResult } from "../services/price-alert.service.js";

type VerifiedSession = Readonly<{ user: Readonly<{ id: string }> }> | null;

type PriceAlertRouteDependencies = Readonly<{
  getSession: (request: Request) => Promise<VerifiedSession>;
  priceAlertService: PriceAlertService;
}>;

export type PriceAlertRouteHandlers = Readonly<{
  list: RequestHandler;
  create: RequestHandler;
  get: RequestHandler;
  update: RequestHandler;
  disable: RequestHandler;
  enable: RequestHandler;
  cancel: RequestHandler;
}>;

function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 255;
}

function routeParam(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function serializeAlert(alert: PriceAlert) {
  return {
    id: alert.id,
    exchange: alert.instrument.exchange,
    symbol: alert.instrument.symbol,
    instrumentKey: alert.instrumentKey,
    condition: alert.condition,
    thresholdPaise: alert.thresholdPaise,
    label: alert.label,
    status: alert.status,
    createdAt: alert.createdAt.toISOString(),
    updatedAt: alert.updatedAt.toISOString(),
    triggeredAt: alert.triggeredAt?.toISOString() ?? null,
    triggeredPricePaise: alert.triggeredPricePaise,
  };
}

function sendResult(response: Response, result: PriceAlertServiceResult): void {
  switch (result.kind) {
    case "created":
      response.status(201).json({ alert: serializeAlert(result.alert), replayed: false });
      return;
    case "replayed":
      response.status(200).json({ alert: serializeAlert(result.alert), replayed: true });
      return;
    case "listed":
      response.status(200).json({
        alerts: result.items.map(serializeAlert),
        pagination: {
          page: result.page,
          pageSize: result.pageSize,
          totalItems: result.totalItems,
          totalPages: result.totalPages,
        },
      });
      return;
    case "found":
    case "updated":
      response.status(200).json({ alert: serializeAlert(result.alert) });
      return;
    case "invalid_user":
      response.status(401).json({ error: "unauthorized" });
      return;
    case "invalid_id":
      response.status(400).json({ error: "invalid_price_alert_id" });
      return;
    case "invalid_idempotency_key":
      response.status(400).json({ error: "invalid_idempotency_key" });
      return;
    case "invalid_configuration":
      response.status(400).json({ error: result.error });
      return;
    case "invalid_query":
      response.status(400).json({ error: result.error });
      return;
    case "idempotency_conflict":
      response.status(409).json({ error: "idempotency_conflict" });
      return;
    case "invalid_transition":
      response.status(409).json({ error: "invalid_price_alert_transition" });
      return;
    case "not_found":
      response.status(404).json({ error: "price_alert_not_found" });
      return;
    case "unavailable":
      response.status(503).json({ error: "price_alert_unavailable" });
      return;
    case "evaluated":
      response.status(503).json({ error: "price_alert_unavailable" });
  }
}

export function createPriceAlertRouteHandlers(
  dependencies: PriceAlertRouteDependencies,
): PriceAlertRouteHandlers {
  function authenticated(
    action: (request: Request, response: Response, userId: string) => Promise<void>,
  ): RequestHandler {
    return async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      try {
        const session = await dependencies.getSession(request);
        if (!session || !isValidUserId(session.user?.id)) {
          response.status(401).json({ error: "unauthorized" });
          return;
        }
        await action(request, response, session.user.id);
      } catch {
        if (!response.headersSent) response.status(503).json({ error: "price_alert_unavailable" });
      }
    };
  }

  return Object.freeze({
    list: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.priceAlertService.list(userId, request.query));
    }),
    create: authenticated(async (request, response, userId) => {
      const key = request.headers["idempotency-key"];
      sendResult(response, await dependencies.priceAlertService.create(userId, request.body, typeof key === "string" ? key : undefined));
    }),
    get: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.priceAlertService.get(userId, routeParam(request.params.alertId)));
    }),
    update: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.priceAlertService.update(userId, routeParam(request.params.alertId), request.body));
    }),
    disable: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.priceAlertService.disable(userId, routeParam(request.params.alertId)));
    }),
    enable: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.priceAlertService.enable(userId, routeParam(request.params.alertId)));
    }),
    cancel: authenticated(async (request, response, userId) => {
      sendResult(response, await dependencies.priceAlertService.cancel(userId, routeParam(request.params.alertId)));
    }),
  });
}

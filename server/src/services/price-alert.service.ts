import {
  PRICE_ALERT_LIMITS,
  createPriceAlertRequestFingerprint,
  evaluatePriceAlert,
  evaluatePriceAlertEvent,
  isValidPriceAlertIdempotencyKey,
  parsePriceAlertListQuery,
  validatePriceAlertConfiguration,
  type PriceAlert,
  type PriceAlertConfiguration,
  type PriceAlertEvaluation,
  type PriceAlertListQuery,
  type PriceAlertStatus,
} from "../domain/price-alert.js";
import type { MarketDataPriceEvent } from "../domain/market-data/market-data.types.js";
import type { PriceAlertLifecyclePayload } from "../realtime/realtime-contracts.js";
import type { PriceAlertPersistence } from "./price-alert-persistence.service.js";
import { realtimeEventPublisher } from "./realtime-event-publisher.js";

export type PriceAlertServiceResult =
  | Readonly<{ kind: "created" | "replayed"; alert: PriceAlert }>
  | Readonly<{ kind: "listed"; items: readonly PriceAlert[]; page: number; pageSize: number; totalItems: number; totalPages: number }>
  | Readonly<{ kind: "found" | "updated"; alert: PriceAlert }>
  | Readonly<{ kind: "not_found" | "invalid_user" | "invalid_id" | "invalid_idempotency_key" | "idempotency_conflict" | "invalid_transition" | "unavailable" }>
  | Readonly<{ kind: "invalid_configuration"; error: string }>
  | Readonly<{ kind: "invalid_query"; error: string }>
  | Readonly<{ kind: "evaluated"; evaluation: PriceAlertEvaluation; alert?: PriceAlert }>;

export type PriceAlertService = Readonly<{
  create: (userId: unknown, body: unknown, idempotencyKey: unknown) => Promise<PriceAlertServiceResult>;
  list: (userId: unknown, query: unknown) => Promise<PriceAlertServiceResult>;
  get: (userId: unknown, alertId: unknown) => Promise<PriceAlertServiceResult>;
  update: (userId: unknown, alertId: unknown, body: unknown) => Promise<PriceAlertServiceResult>;
  disable: (userId: unknown, alertId: unknown) => Promise<PriceAlertServiceResult>;
  enable: (userId: unknown, alertId: unknown) => Promise<PriceAlertServiceResult>;
  cancel: (userId: unknown, alertId: unknown) => Promise<PriceAlertServiceResult>;
  evaluateObservation: (userId: unknown, alertId: unknown, observation: unknown) => Promise<PriceAlertServiceResult>;
  evaluateEvent: (alertId: unknown, event: MarketDataPriceEvent) => Promise<PriceAlertServiceResult>;
}>;

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= PRICE_ALERT_LIMITS.maxUserIdLength;
}

function isValidAlertId(value: unknown): value is string {
  return typeof value === "string" && OBJECT_ID_PATTERN.test(value);
}

function publishAlertLifecycle(
  userId: string,
  alert: PriceAlert,
  eventType: PriceAlertLifecyclePayload["eventType"],
): void {
  if (alert.status === "TRIGGERED" || !Number.isFinite(alert.updatedAt.getTime())) return;
  const occurredAt = new Date(alert.updatedAt.getTime());
  realtimeEventPublisher.publishPriceAlertLifecycle(
    userId,
    { alertId: alert.id, eventType, status: alert.status },
    `price-alert:${alert.id}:${eventType}:${occurredAt.getTime()}`,
    occurredAt,
  );
}

export function createPriceAlertService(
  persistence: PriceAlertPersistence,
  clock: () => Date = () => new Date(),
): PriceAlertService {
  let preparation: Promise<void> | null = null;

  async function prepare(): Promise<void> {
    preparation ??= persistence.prepare().catch((error: unknown) => {
      preparation = null;
      throw error;
    });
    await preparation;
  }

  async function validIdentity(userId: unknown, alertId: unknown): Promise<"invalid_user" | "invalid_id" | null> {
    if (!isValidUserId(userId)) return "invalid_user";
    if (!isValidAlertId(alertId)) return "invalid_id";
    return null;
  }

  async function transition(
    userId: unknown,
    alertId: unknown,
    operation: "disable" | "enable" | "cancel",
  ): Promise<PriceAlertServiceResult> {
    const invalid = await validIdentity(userId, alertId);
    if (invalid) return { kind: invalid };
    const ownerId = userId as string;
    const id = alertId as string;
    try {
      await prepare();
      const current = await persistence.findForUser(ownerId, id);
      if (!current) return { kind: "not_found" };
      const target: PriceAlertStatus = operation === "disable" ? "DISABLED" : operation === "enable" ? "ACTIVE" : "CANCELLED";
      if (current.status === target) return { kind: "updated", alert: current };
      const from: readonly PriceAlertStatus[] = operation === "disable"
        ? ["ACTIVE"]
        : operation === "enable"
          ? ["DISABLED"]
          : ["ACTIVE", "DISABLED"];
      if (!from.includes(current.status)) return { kind: "invalid_transition" };
      const updated = await persistence.transitionForUser(ownerId, id, from, target, clock());
      if (updated) {
        publishAlertLifecycle(ownerId, updated, operation === "disable" ? "disabled" : operation === "enable" ? "enabled" : "cancelled");
        return { kind: "updated", alert: updated };
      }
      const raced = await persistence.findForUser(ownerId, id);
      if (!raced) return { kind: "not_found" };
      return raced.status === target
        ? { kind: "updated", alert: raced }
        : { kind: "invalid_transition" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  return Object.freeze({
    async create(userId, body, rawIdempotencyKey) {
      if (!isValidUserId(userId)) return { kind: "invalid_user" };
      const parsed = validatePriceAlertConfiguration(body);
      if (!parsed.success) return { kind: "invalid_configuration", error: parsed.error };
      if (!isValidPriceAlertIdempotencyKey(rawIdempotencyKey)) return { kind: "invalid_idempotency_key" };
      const configuration: PriceAlertConfiguration = parsed.configuration;
      const requestFingerprint = createPriceAlertRequestFingerprint(userId, configuration);
      try {
        await prepare();
        const result = await persistence.createForUser({
          userId,
          configuration,
          idempotencyKey: rawIdempotencyKey,
          requestFingerprint,
          now: clock(),
        });
        if (result.kind === "idempotency_conflict") return { kind: "idempotency_conflict" };
        if (!result.alert) return { kind: "unavailable" };
        if (result.kind === "created") publishAlertLifecycle(userId, result.alert, "created");
        return { kind: result.kind, alert: result.alert };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async list(userId, rawQuery) {
      if (!isValidUserId(userId)) return { kind: "invalid_user" };
      const parsed = parsePriceAlertListQuery(rawQuery);
      if (!parsed.success) return { kind: "invalid_query", error: parsed.error };
      try {
        await prepare();
        const page = await persistence.listForUser(userId, parsed.query as PriceAlertListQuery);
        return {
          kind: "listed",
          items: page.items,
          page: parsed.query.page,
          pageSize: parsed.query.pageSize,
          totalItems: page.totalItems,
          totalPages: Math.ceil(page.totalItems / parsed.query.pageSize),
        };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async get(userId, alertId) {
      const invalid = await validIdentity(userId, alertId);
      if (invalid) return { kind: invalid };
      try {
        await prepare();
        const alert = await persistence.findForUser(userId as string, alertId as string);
        return alert ? { kind: "found", alert } : { kind: "not_found" };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async update(userId, alertId, body) {
      const invalid = await validIdentity(userId, alertId);
      if (invalid) return { kind: invalid };
      const parsed = validatePriceAlertConfiguration(body);
      if (!parsed.success) return { kind: "invalid_configuration", error: parsed.error };
      try {
        await prepare();
        const updated = await persistence.updateForUser(userId as string, alertId as string, parsed.configuration, clock());
        if (updated) {
          publishAlertLifecycle(userId as string, updated, "updated");
          return { kind: "updated", alert: updated };
        }
        const existing = await persistence.findForUser(userId as string, alertId as string);
        return existing ? { kind: "invalid_transition" } : { kind: "not_found" };
      } catch {
        return { kind: "unavailable" };
      }
    },
    disable: (userId, alertId) => transition(userId, alertId, "disable"),
    enable: (userId, alertId) => transition(userId, alertId, "enable"),
    cancel: (userId, alertId) => transition(userId, alertId, "cancel"),
    async evaluateObservation(userId, alertId, observation) {
      const invalid = await validIdentity(userId, alertId);
      if (invalid) return { kind: invalid };
      try {
        await prepare();
        const current = await persistence.findForUser(userId as string, alertId as string);
        if (!current) return { kind: "not_found" };
        const evaluatedAt = clock();
        const evaluation = evaluatePriceAlert(current, observation, evaluatedAt);
        if (evaluation.kind !== "condition_met") return { kind: "evaluated", evaluation };
        const triggered = await persistence.triggerForUserIfActive(
          userId as string,
          alertId as string,
          current.instrumentKey,
          current.condition,
          current.thresholdPaise,
          current.updatedAt,
          evaluation.observedPricePaise,
          evaluation.observedAt,
          evaluatedAt,
        );
        return triggered
          ? { kind: "evaluated", evaluation, alert: triggered }
          : { kind: "evaluated", evaluation: { kind: "not_eligible" } };
      } catch {
        return { kind: "unavailable" };
      }
    },
    async evaluateEvent(alertId, event) {
      if (!isValidAlertId(alertId)) return { kind: "invalid_id" };
      try {
        await prepare();
        const current = await persistence.findById(alertId);
        if (!current) return { kind: "not_found" };
        const evaluatedAt = clock();
        const evaluation = evaluatePriceAlertEvent(current, event, evaluatedAt);
        if (evaluation.kind !== "condition_met") return { kind: "evaluated", evaluation };
        const triggered = await persistence.triggerForUserIfActive(
          current.userId,
          current.id,
          current.instrumentKey,
          current.condition,
          current.thresholdPaise,
          current.updatedAt,
          evaluation.observedPricePaise,
          evaluation.observedAt,
          evaluatedAt,
        );
        return triggered
          ? { kind: "evaluated", evaluation, alert: triggered }
          : { kind: "evaluated", evaluation: { kind: "not_eligible" } };
      } catch {
        return { kind: "unavailable" };
      }
    },
  });
}

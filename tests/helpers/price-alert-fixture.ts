import {
  canonicalInstrumentKey,
  type PriceAlert,
  type PriceAlertConfiguration,
  type PriceAlertListQuery,
  type PriceAlertStatus,
} from "../../server/src/domain/price-alert.ts";
import type {
  NewPriceAlert,
  PriceAlertPersistence,
} from "../../server/src/services/price-alert-persistence.service.ts";
import { createPriceAlertService } from "../../server/src/services/price-alert.service.ts";

export const FIXED_NOW = new Date("2026-03-01T10:00:00.000Z");
const FIXED_ID = "000000000000000000000001";

export function createPriceAlertFixture() {
  const records = new Map<string, PriceAlert>();
  const keyRecords = new Map<string, { fingerprint: string; alertId: string }>();
  let nextId = 1;

  const repository: PriceAlertPersistence = {
    async prepare() {},
    async createForUser(input: NewPriceAlert) {
      const ownerKey = `${input.userId}:${input.idempotencyKey}`;
      const existing = keyRecords.get(ownerKey);
      if (existing) {
        return existing.fingerprint === input.requestFingerprint
          ? { kind: "replayed", alert: records.get(existing.alertId)! }
          : { kind: "idempotency_conflict" };
      }
      const id = (nextId++).toString(16).padStart(24, "0");
      const alert = makePriceAlert(id, input.userId, input.configuration, input.now);
      records.set(id, alert);
      keyRecords.set(ownerKey, { fingerprint: input.requestFingerprint, alertId: id });
      return { kind: "created", alert };
    },
    async listForUser(userId: string, query: PriceAlertListQuery) {
      const filtered = [...records.values()]
        .filter((alert) => alert.userId === userId)
        .filter((alert) => !query.filters.status || alert.status === query.filters.status)
        .filter((alert) => !query.filters.exchange || alert.instrument.exchange === query.filters.exchange)
        .filter((alert) => !query.filters.symbol || alert.instrument.symbol === query.filters.symbol)
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id));
      return { items: filtered.slice(query.offset, query.offset + query.pageSize), totalItems: filtered.length };
    },
    async findForUser(userId, alertId) {
      const alert = records.get(alertId);
      return alert?.userId === userId ? alert : null;
    },
    async updateForUser(userId, alertId, configuration, now) {
      const current = records.get(alertId);
      if (!current || current.userId !== userId || !["ACTIVE", "DISABLED"].includes(current.status)) return null;
      const updated = { ...current, ...configuration, updatedAt: now };
      records.set(alertId, updated);
      return updated;
    },
    async transitionForUser(userId, alertId, from, to, now) {
      const current = records.get(alertId);
      if (!current || current.userId !== userId || !from.includes(current.status)) return null;
      const updated = { ...current, status: to, updatedAt: now };
      records.set(alertId, updated);
      return updated;
    },
    async triggerForUserIfActive(userId, alertId, instrumentKey, expectedCondition, expectedThresholdPaise, expectedUpdatedAt, observedPricePaise, observedAt, updatedAt) {
      const current = records.get(alertId);
      if (!current || current.userId !== userId || current.instrumentKey !== instrumentKey || current.condition !== expectedCondition || current.thresholdPaise !== expectedThresholdPaise || current.updatedAt.getTime() !== expectedUpdatedAt.getTime() || current.status !== "ACTIVE") return null;
      const updated = { ...current, status: "TRIGGERED" as const, triggeredAt: observedAt, triggeredPricePaise: observedPricePaise, updatedAt };
      records.set(alertId, updated);
      return updated;
    },
  };

  const service = createPriceAlertService(repository, () => new Date(FIXED_NOW));
  return { service, repository, records };
}

export function makePriceAlert(
  id: string,
  userId: string,
  configuration: PriceAlertConfiguration,
  now: Date = FIXED_NOW,
  status: PriceAlertStatus = "ACTIVE",
): PriceAlert {
  return {
    id,
    userId,
    ...configuration,
    instrumentKey: canonicalInstrumentKey(configuration.instrument),
    status,
    createdAt: new Date(now),
    updatedAt: new Date(now),
    triggeredAt: null,
    triggeredPricePaise: null,
  };
}

export const ALERT_ID = FIXED_ID;

import {
  normalizeInstrumentIdentity,
  type InstrumentIdentity,
} from "../market-data/market-data-api";

export const PRICE_ALERT_PAGE_SIZE = 20;

export type PriceAlertCondition = "ABOVE" | "BELOW";
export type PriceAlertStatus = "ACTIVE" | "TRIGGERED" | "DISABLED" | "CANCELLED";

export type PriceAlertInput = Readonly<InstrumentIdentity & {
  condition: PriceAlertCondition;
  thresholdPaise: number;
  label?: string;
}>;

export type PriceAlert = Readonly<InstrumentIdentity & {
  id: string;
  instrumentKey: string;
  condition: PriceAlertCondition;
  thresholdPaise: number;
  label: string | null;
  status: PriceAlertStatus;
  createdAt: string;
  updatedAt: string;
  triggeredAt: string | null;
  triggeredPricePaise: number | null;
}>;

export type PriceAlertPage = Readonly<{
  alerts: readonly PriceAlert[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}>;

export type PriceAlertFilters = Readonly<{
  status?: PriceAlertStatus;
  exchange?: InstrumentIdentity["exchange"];
  symbol?: string;
}>;

export class PriceAlertApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "PriceAlertApiError";
  }
}

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STATUSES = new Set<PriceAlertStatus>(["ACTIVE", "TRIGGERED", "DISABLED", "CANCELLED"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => Object.hasOwn(value, key));
}

function isDateString(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parsePriceAlert(value: unknown): PriceAlert | null {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "id", "exchange", "symbol", "instrumentKey", "condition", "thresholdPaise", "label", "status",
    "createdAt", "updatedAt", "triggeredAt", "triggeredPricePaise",
  ])) return null;
  const instrument = normalizeInstrumentIdentity(value);
  if (
    !instrument ||
    typeof value.id !== "string" || !OBJECT_ID_PATTERN.test(value.id) ||
    value.instrumentKey !== `${instrument.exchange}:${instrument.symbol}` ||
    (value.condition !== "ABOVE" && value.condition !== "BELOW") ||
    !isPositiveSafeInteger(value.thresholdPaise) ||
    !(value.label === null || (typeof value.label === "string" && value.label.trim().length > 0 && value.label.length <= 120)) ||
    typeof value.status !== "string" || !STATUSES.has(value.status as PriceAlertStatus) ||
    !isDateString(value.createdAt) || !isDateString(value.updatedAt)
  ) return null;

  const triggered = value.status === "TRIGGERED";
  if (
    (triggered && (!isDateString(value.triggeredAt) || !isPositiveSafeInteger(value.triggeredPricePaise))) ||
    (!triggered && (value.triggeredAt !== null || value.triggeredPricePaise !== null))
  ) return null;

  return {
    ...instrument,
    id: value.id,
    instrumentKey: value.instrumentKey,
    condition: value.condition,
    thresholdPaise: value.thresholdPaise,
    label: value.label,
    status: value.status as PriceAlertStatus,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    triggeredAt: value.triggeredAt as string | null,
    triggeredPricePaise: value.triggeredPricePaise as number | null,
  };
}

export function createPriceAlertIdempotencyKey(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "");
}

export function createPriceAlertsApi(fetcher: typeof fetch = fetch) {
  async function request(path: string, method = "GET", body?: unknown, idempotencyKey?: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(path, {
        method,
        credentials: "include",
        cache: "no-store",
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new PriceAlertApiError("network_error", 0);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new PriceAlertApiError("invalid_response", response.status);
    }
    if (!response.ok) {
      const code = isRecord(payload) && typeof payload.error === "string" ? payload.error : "unavailable";
      throw new PriceAlertApiError(code, response.status);
    }
    return payload;
  }

  async function parseAlertResponse(payload: unknown): Promise<PriceAlert> {
    if (!isRecord(payload) || !hasOnlyKeys(payload, ["alert"])) throw new PriceAlertApiError("invalid_response", 200);
    const alert = parsePriceAlert(payload.alert);
    if (!alert) throw new PriceAlertApiError("invalid_response", 200);
    return alert;
  }

  return Object.freeze({
    async list(page = 1, filters: PriceAlertFilters = {}): Promise<PriceAlertPage> {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PRICE_ALERT_PAGE_SIZE) });
      for (const [key, value] of Object.entries(filters)) {
        if (typeof value === "string" && value.trim()) params.set(key, value.trim());
      }
      const payload = await request(`/api/price-alerts?${params.toString()}`);
      if (!isRecord(payload) || !hasOnlyKeys(payload, ["alerts", "pagination"]) || !Array.isArray(payload.alerts) || !isRecord(payload.pagination)) {
        throw new PriceAlertApiError("invalid_response", 200);
      }
      const pagination = payload.pagination;
      const { pageSize, totalItems, totalPages } = pagination;
      if (
        pagination.page !== page || pageSize !== PRICE_ALERT_PAGE_SIZE ||
        typeof totalItems !== "number" || !Number.isSafeInteger(totalItems) || totalItems < 0 ||
        typeof totalPages !== "number" || !Number.isSafeInteger(totalPages) ||
        totalPages !== Math.ceil(totalItems / PRICE_ALERT_PAGE_SIZE) || payload.alerts.length > PRICE_ALERT_PAGE_SIZE
      ) throw new PriceAlertApiError("invalid_response", 200);
      const alerts = payload.alerts.map(parsePriceAlert);
      if (alerts.some((alert) => alert === null)) throw new PriceAlertApiError("invalid_response", 200);
      return {
        alerts: alerts as PriceAlert[],
        page,
        pageSize: PRICE_ALERT_PAGE_SIZE,
        totalItems,
        totalPages,
      };
    },
    async get(alertId: string): Promise<PriceAlert> {
      return parseAlertResponse(await request(`/api/price-alerts/${encodeURIComponent(alertId)}`));
    },
    async create(input: PriceAlertInput, idempotencyKey: string): Promise<Readonly<{ alert: PriceAlert; replayed: boolean }>> {
      const payload = await request("/api/price-alerts", "POST", input, idempotencyKey);
      if (!isRecord(payload) || !hasOnlyKeys(payload, ["alert", "replayed"]) || typeof payload.replayed !== "boolean") {
        throw new PriceAlertApiError("invalid_response", 201);
      }
      const alert = parsePriceAlert(payload.alert);
      if (!alert) throw new PriceAlertApiError("invalid_response", 201);
      return { alert, replayed: payload.replayed };
    },
    async update(alertId: string, input: PriceAlertInput): Promise<PriceAlert> {
      return parseAlertResponse(await request(`/api/price-alerts/${encodeURIComponent(alertId)}`, "PATCH", input));
    },
    async disable(alertId: string): Promise<PriceAlert> {
      return parseAlertResponse(await request(`/api/price-alerts/${encodeURIComponent(alertId)}/disable`, "POST"));
    },
    async enable(alertId: string): Promise<PriceAlert> {
      return parseAlertResponse(await request(`/api/price-alerts/${encodeURIComponent(alertId)}/enable`, "POST"));
    },
    async cancel(alertId: string): Promise<PriceAlert> {
      return parseAlertResponse(await request(`/api/price-alerts/${encodeURIComponent(alertId)}`, "DELETE"));
    },
  });
}

export const priceAlertsApi = createPriceAlertsApi();

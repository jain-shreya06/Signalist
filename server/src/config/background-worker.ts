export type BackgroundWorkerConfig = Readonly<{
  enabled: boolean;
  concurrency: number;
  pollIntervalMs: number;
  leaseMs: number;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
  maxEventFanout: number;
  maxInstrumentSubscriptions: number;
  maxUnresolvedJobs: number;
  completedJobRetentionMs: number;
}>;

const DEFAULTS = Object.freeze<BackgroundWorkerConfig>({
  enabled: false,
  concurrency: 2,
  pollIntervalMs: 1_000,
  leaseMs: 30_000,
  maxAttempts: 8,
  retryBaseMs: 1_000,
  retryMaxMs: 60_000,
  maxEventFanout: 250,
  maxInstrumentSubscriptions: 50,
  maxUnresolvedJobs: 10_000,
  completedJobRetentionMs: 30 * 24 * 60 * 60 * 1_000,
});

function parseInteger(value: string | undefined, fallback: number, minimum: number, maximum: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`${name} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} is outside its supported range.`);
  }
  return parsed;
}

function parseEnabled(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") return DEFAULTS.enabled;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("ORDER_QUEUE_WORKER_ENABLED must be true or false.");
}

export function readBackgroundWorkerConfig(environment: NodeJS.ProcessEnv = process.env): BackgroundWorkerConfig {
  const config: BackgroundWorkerConfig = {
    enabled: parseEnabled(environment.ORDER_QUEUE_WORKER_ENABLED),
    concurrency: parseInteger(environment.ORDER_QUEUE_CONCURRENCY, DEFAULTS.concurrency, 1, 16, "ORDER_QUEUE_CONCURRENCY"),
    pollIntervalMs: parseInteger(environment.ORDER_QUEUE_POLL_INTERVAL_MS, DEFAULTS.pollIntervalMs, 100, 60_000, "ORDER_QUEUE_POLL_INTERVAL_MS"),
    leaseMs: parseInteger(environment.ORDER_QUEUE_LEASE_MS, DEFAULTS.leaseMs, 1_000, 300_000, "ORDER_QUEUE_LEASE_MS"),
    maxAttempts: parseInteger(environment.ORDER_QUEUE_MAX_ATTEMPTS, DEFAULTS.maxAttempts, 1, 100, "ORDER_QUEUE_MAX_ATTEMPTS"),
    retryBaseMs: parseInteger(environment.ORDER_QUEUE_RETRY_BASE_MS, DEFAULTS.retryBaseMs, 100, 60_000, "ORDER_QUEUE_RETRY_BASE_MS"),
    retryMaxMs: parseInteger(environment.ORDER_QUEUE_RETRY_MAX_MS, DEFAULTS.retryMaxMs, 100, 3_600_000, "ORDER_QUEUE_RETRY_MAX_MS"),
    maxEventFanout: parseInteger(environment.ORDER_QUEUE_MAX_EVENT_FANOUT, DEFAULTS.maxEventFanout, 1, 5_000, "ORDER_QUEUE_MAX_EVENT_FANOUT"),
    maxInstrumentSubscriptions: parseInteger(environment.ORDER_QUEUE_MAX_INSTRUMENT_SUBSCRIPTIONS, DEFAULTS.maxInstrumentSubscriptions, 1, 100, "ORDER_QUEUE_MAX_INSTRUMENT_SUBSCRIPTIONS"),
    maxUnresolvedJobs: parseInteger(environment.ORDER_QUEUE_MAX_UNRESOLVED_JOBS, DEFAULTS.maxUnresolvedJobs, 100, 1_000_000, "ORDER_QUEUE_MAX_UNRESOLVED_JOBS"),
    completedJobRetentionMs: parseInteger(environment.ORDER_QUEUE_COMPLETED_RETENTION_MS, DEFAULTS.completedJobRetentionMs, 86_400_000, 3_155_760_000_000, "ORDER_QUEUE_COMPLETED_RETENTION_MS"),
  };
  if (config.retryMaxMs < config.retryBaseMs) throw new Error("ORDER_QUEUE_RETRY_MAX_MS must be at least ORDER_QUEUE_RETRY_BASE_MS.");
  if (config.enabled && environment.MONGODB_TRANSACTIONS_ENABLED !== "true") {
    throw new Error("ORDER_QUEUE_WORKER_ENABLED requires MONGODB_TRANSACTIONS_ENABLED=true.");
  }
  return Object.freeze(config);
}
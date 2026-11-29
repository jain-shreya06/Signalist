import { randomUUID } from "node:crypto";
import type { BackgroundWorkerConfig } from "../config/background-worker.js";
import type { BackgroundJobClaim, BackgroundJobErrorClass, BackgroundJobPersistence } from "./background-job-persistence.service.js";
import { BackgroundJobProcessingError, type BackgroundJobProcessor } from "./background-job-processor.service.js";

type BackgroundJobWorkerOptions = Readonly<{
  queue: BackgroundJobPersistence;
  processor: BackgroundJobProcessor;
  config: BackgroundWorkerConfig;
  recoverPendingJobs?: () => Promise<void>;
  workerId?: string;
  clock?: () => Date;
}>;

function safeFailure(error: unknown): Readonly<{
  classification: BackgroundJobErrorClass;
  retryable: boolean;
  summary: string;
}> {
  if (error instanceof BackgroundJobProcessingError) {
    return {
      classification: error.classification,
      retryable: error.retryable,
      summary: error.safeSummary,
    };
  }
  return {
    classification: "worker_error",
    retryable: true,
    summary: "Background processing failed unexpectedly.",
  };
}

function retryDelay(attempt: number, baseMs: number, maximumMs: number): number {
  const exponent = Math.min(30, Math.max(0, attempt - 1));
  const bounded = Math.min(maximumMs, baseMs * (2 ** exponent));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(maximumMs, Math.max(1, Math.floor(bounded * jitter)));
}

function log(level: "info" | "warn" | "error", fields: Readonly<Record<string, unknown>>): void {
  const line = JSON.stringify({ component: "persistent_order_queue", ...fields });
  console[level](line);
}

export function createBackgroundJobWorker(options: BackgroundJobWorkerOptions) {
  const clock = options.clock ?? (() => new Date());
  const workerId = options.workerId ?? `signalist-${randomUUID()}`;
  let running = false;
  let loop: Promise<void> | null = null;
  let wakeDelay: (() => void) | null = null;

  async function delay(milliseconds: number): Promise<void> {
    if (!running) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wakeDelay = null;
        resolve();
      }, milliseconds);
      wakeDelay = () => {
        clearTimeout(timer);
        wakeDelay = null;
        resolve();
      };
    });
  }

  function recordClaim(claim: BackgroundJobClaim, outcome: string, durationMs: number): void {
    log("info", {
      jobId: claim.id,
      jobType: claim.jobType,
      orderId: claim.relatedOrderId,
      sourceEventId: claim.sourceEventId,
      attempt: claim.attemptCount,
      workerId,
      outcome,
      durationMs: Math.max(0, Math.floor(durationMs)),
    });
  }

  async function processClaim(claim: BackgroundJobClaim): Promise<void> {
    const startedAt = clock();
    let ownershipLost = false;
    const heartbeatEnabled = claim.jobType !== "MARKET_DATA_EVENT" && claim.jobType !== "ORDER_EVALUATION";
    const heartbeat = heartbeatEnabled
      ? setInterval(() => {
          const now = clock();
          if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime())) return;
          void options.queue.renewClaim(claim, now, options.config.leaseMs).then((renewed) => {
            if (!renewed) ownershipLost = true;
          }).catch(() => {
            ownershipLost = true;
          });
        }, Math.max(500, Math.floor(options.config.leaseMs / 3)))
      : undefined;
    heartbeat?.unref();

    try {
      if (claim.terminalizationOnly) {
        const now = clock();
        if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime())) return;
        if (heartbeat) clearInterval(heartbeat);
        const durationMs = Math.max(0, now.getTime() - startedAt.getTime());
        const deadLettered = await options.processor.terminalizeAndDeadLetter(
          claim,
          now,
          "retry_exhausted",
          "Bounded processing attempts were exhausted; the conditional order is held for reconciliation.",
          durationMs,
        );
        recordClaim(claim, deadLettered ? "dead_lettered" : "dead_letter_ownership_lost", durationMs);
        return;
      }

      const outcome = await options.processor.process(claim);
      if (outcome === "lease_lost" || ownershipLost) {
        recordClaim(claim, "lease_lost", clock().getTime() - startedAt.getTime());
        return;
      }
      if (outcome === "completed") {
        const now = clock();
        const completed = await options.queue.completeClaim(claim, now);
        if (!completed) {
          recordClaim(claim, "completion_ownership_lost", now.getTime() - startedAt.getTime());
          return;
        }
      }
      recordClaim(claim, outcome, clock().getTime() - startedAt.getTime());
    } catch (error) {
      if (heartbeat) clearInterval(heartbeat);
      const failure = safeFailure(error);
      const now = clock();
      if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime())) return;
      const durationMs = Math.max(0, now.getTime() - startedAt.getTime());
      if (ownershipLost) {
        recordClaim(claim, "lease_lost_after_error", durationMs);
        return;
      }
      const shouldDeadLetter = !failure.retryable || claim.attemptCount >= claim.maxAttempts;
      if (shouldDeadLetter) {
        let terminal = false;
        try {
          terminal = await options.processor.terminalizeAndDeadLetter(
            claim,
            now,
            failure.classification,
            failure.summary,
            durationMs,
          );
        } catch (terminalizationError) {
          const terminalizationFailure = safeFailure(terminalizationError);
          const retryAt = new Date(now.getTime() + retryDelay(
            claim.attemptCount,
            options.config.retryBaseMs,
            options.config.retryMaxMs,
          ));
          const rescheduled = await options.queue.retryClaim(
            claim,
            now,
            retryAt,
            terminalizationFailure.classification,
            terminalizationFailure.summary,
            durationMs,
          );
          recordClaim(claim, rescheduled ? "terminalization_retry_scheduled" : "terminalization_ownership_lost", durationMs);
          log("warn", {
            jobId: claim.id,
            jobType: claim.jobType,
            orderId: claim.relatedOrderId,
            attempt: claim.attemptCount,
            workerId,
            failureClass: terminalizationFailure.classification,
            retryAt: rescheduled ? retryAt.toISOString() : undefined,
            summary: terminalizationFailure.summary,
          });
          return;
        }
        recordClaim(claim, terminal ? "dead_lettered" : "dead_letter_ownership_lost", durationMs);
        log("error", {
          jobId: claim.id,
          jobType: claim.jobType,
          orderId: claim.relatedOrderId,
          attempt: claim.attemptCount,
          workerId,
          failureClass: failure.classification,
          summary: failure.summary,
        });
        return;
      }
      const retryAt = new Date(now.getTime() + retryDelay(
        claim.attemptCount,
        options.config.retryBaseMs,
        options.config.retryMaxMs,
      ));
      const rescheduled = await options.queue.retryClaim(
        claim,
        now,
        retryAt,
        failure.classification,
        failure.summary,
        durationMs,
      );
      recordClaim(claim, rescheduled ? "retry_scheduled" : "retry_ownership_lost", durationMs);
      log("warn", {
        jobId: claim.id,
        jobType: claim.jobType,
        orderId: claim.relatedOrderId,
        attempt: claim.attemptCount,
        workerId,
        failureClass: failure.classification,
        retryAt: rescheduled ? retryAt.toISOString() : undefined,
        summary: failure.summary,
      });
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  async function run(): Promise<void> {
    let lastRecoveryAt = 0;
    while (running) {
      const currentTime = clock().getTime();
      if (options.recoverPendingJobs && Number.isFinite(currentTime) && currentTime - lastRecoveryAt >= 30_000) {
        lastRecoveryAt = currentTime;
        try {
          await options.recoverPendingJobs();
        } catch {
          log("warn", { workerId, outcome: "recovery_scan_failed" });
        }
      }
      const claimed: BackgroundJobClaim[] = [];
      try {
        for (let index = 0; index < options.config.concurrency && running; index += 1) {
          const now = clock();
          if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime())) throw new Error("Worker clock unavailable.");
          const claim = await options.queue.claimNext(workerId, now, options.config.leaseMs);
          if (!claim) break;
          claimed.push(claim);
        }
      } catch {
        log("error", { workerId, outcome: "claim_failed", failureClass: "database_unavailable" });
      }
      if (claimed.length > 0) {
        await Promise.all(claimed.map((claim) => processClaim(claim).catch(() => {
          log("error", {
            jobId: claim.id,
            jobType: claim.jobType,
            attempt: claim.attemptCount,
            workerId,
            outcome: "worker_loop_error",
          });
        })));
      } else {
        await delay(options.config.pollIntervalMs);
      }
    }
  }

  async function start(): Promise<void> {
    if (!options.config.enabled || running) return;
    await options.queue.prepare();
    running = true;
    loop = run().catch(() => {
      log("error", { workerId, outcome: "worker_stopped_unexpectedly" });
      running = false;
    });
    log("info", { workerId, outcome: "started", concurrency: options.config.concurrency });
  }

  async function close(): Promise<void> {
    if (!running) {
      if (loop) await loop;
      return;
    }
    running = false;
    wakeDelay?.();
    if (loop) await loop;
    log("info", { workerId, outcome: "stopped" });
  }

  return Object.freeze({ start, close, workerId });
}
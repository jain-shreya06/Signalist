import { createHash, randomUUID } from "node:crypto";
import {
  decimalInrToPaise,
  validateCanonicalTimestamp,
} from "../../domain/market-data/market-data.validation.js";
import { validateProviderInstrumentMapping } from "../../domain/market-data/provider-mapping.js";
import type {
  DataMode,
  InstrumentIdentity,
  MarketDataExchange,
  MarketDataPriceEvent,
  ProviderCapabilityDescriptor,
  ProviderInstrumentMapping,
} from "../../domain/market-data/market-data.types.js";
import type {
  MarketDataStreamProviderHandlers,
  MarketDataStreamStatus,
  MarketDataStreamingProvider,
} from "../../services/market-data-streaming.service.js";

const FINNHUB_PROVIDER_ID = "finnhub";
const FINNHUB_WEBSOCKET_URL = "wss://ws.finnhub.io";
const DEFAULT_RECONNECT_LIMIT = 8;
const DEFAULT_MAX_SUBSCRIPTIONS = 50;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 30_000;
const MAX_WEBSOCKET_MESSAGE_LENGTH = 1_000_000;

export type FinnhubStreamingEntitlement = Readonly<{
  status: "verified";
  sourceUrl: string;
  verifiedAt: string;
  verifiedBy: string;
  accountPlan: string;
  exchange: MarketDataExchange;
  capability: "trade_stream";
  dataMode: DataMode;
}>;

export type FinnhubWebSocketConfiguration = Readonly<{
  enabled: boolean;
  token?: string;
  mappings: readonly ProviderInstrumentMapping[];
  entitlements?: readonly FinnhubStreamingEntitlement[];
  unsubscribeVerified?: boolean;
}>;

export type FinnhubWebSocketLike = Readonly<{
  readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
}>;

export type FinnhubWebSocketFactory = (url: string) => FinnhubWebSocketLike;

export type FinnhubWebSocketAdapterOptions = Readonly<{
  socketFactory?: FinnhubWebSocketFactory;
  clock?: () => Date;
  random?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  maxReconnectAttempts?: number;
  maxSubscriptions?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}>;

type FinnhubTrade = Readonly<{
  s: string;
  p: string;
  t: number;
  v: number;
  c?: readonly string[];
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidEntitlement(value: unknown): value is FinnhubStreamingEntitlement {
  if (!isRecord(value) || value.status !== "verified" || value.capability !== "trade_stream") return false;
  if (value.exchange !== "NSE" && value.exchange !== "BSE") return false;
  if (value.dataMode !== "realtime" && value.dataMode !== "delayed") return false;
  if (typeof value.sourceUrl !== "string" || typeof value.verifiedBy !== "string" ||
      !value.verifiedBy.trim() || typeof value.accountPlan !== "string" || !value.accountPlan.trim()) return false;
  const timestamp = validateCanonicalTimestamp(new Date(value.verifiedAt as string));
  if (!timestamp.success || typeof value.verifiedAt !== "string" ||
      timestamp.timestamp.toISOString() !== value.verifiedAt) return false;
  try {
    const source = new URL(value.sourceUrl);
    return source.protocol === "https:" &&
      ["finnhub.io", "www.finnhub.io", "docs.finnhub.io"].includes(source.hostname);
  } catch {
    return false;
  }
}

function parseTrade(value: unknown, marker: string): FinnhubTrade | undefined {
  const rawPrice = exactNumericField(value, `${marker}:p`);
  const rawTimestamp = exactNumericField(value, `${marker}:t`);
  if (
    rawPrice === undefined || rawPrice.length > 32 || rawTimestamp === undefined ||
    rawTimestamp.length > 16 || !/^\d+$/.test(rawTimestamp)
  ) return undefined;
  const timestamp = BigInt(rawTimestamp);
  if (timestamp <= 0n || timestamp > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const date = new Date(Number(timestamp));
  if (!Number.isFinite(date.getTime())) return undefined;
  const price = decimalInrToPaise(rawPrice);
  if (!isRecord(value) || typeof value.s !== "string" || !value.s.trim() ||
      !price.success || price.paise <= 0 ||
      typeof value.v !== "number" || !Number.isFinite(value.v) || value.v < 0 ||
      (value.c !== undefined && (!Array.isArray(value.c) || !value.c.every((condition) => typeof condition === "string")))) {
    return undefined;
  }
  return {
    s: value.s.trim(),
    p: rawPrice,
    t: Number(timestamp),
    v: value.v,
    ...(value.c === undefined ? {} : { c: value.c as readonly string[] }),
  };
}

function exactNumericField(value: unknown, marker: string): string | undefined {
  return isRecord(value) && Object.keys(value).length === 1 && typeof value[marker] === "string"
    ? value[marker]
    : undefined;
}

function skipMessageString(text: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    if (escaped) escaped = false;
    else if (text[index] === "\\") escaped = true;
    else if (text[index] === "\"") return index + 1;
  }
  return -1;
}

function preserveExactTradeNumbers(text: string): { json: string; marker: string } | undefined {
  const marker = `__finnhub_exact_${randomUUID()}__`;
  const replacements: { start: number; end: number; replacement: string }[] = [];
  for (let index = 0; index < text.length;) {
    if (text[index] !== "\"") {
      index += 1;
      continue;
    }
    const stringEnd = skipMessageString(text, index);
    if (stringEnd < 0) return undefined;
    let key: unknown;
    try {
      key = JSON.parse(text.slice(index, stringEnd)) as unknown;
    } catch {
      return undefined;
    }
    if (key === "p" || key === "t") {
      let valueStart = stringEnd;
      while (/\s/.test(text[valueStart] ?? "")) valueStart += 1;
      if (text[valueStart] === ":") {
        valueStart += 1;
        while (/\s/.test(text[valueStart] ?? "")) valueStart += 1;
        const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(valueStart));
        if (number) {
          const valueEnd = valueStart + number[0].length;
          if (!/[\s,}\]]/.test(text[valueEnd] ?? "")) return undefined;
          replacements.push({
            start: valueStart,
            end: valueEnd,
            replacement: JSON.stringify({ [`${marker}:${key}`]: number[0] }),
          });
        }
      }
    }
    index = stringEnd;
  }
  let json = text;
  for (const replacement of replacements.reverse()) {
    json = `${json.slice(0, replacement.start)}${replacement.replacement}${json.slice(replacement.end)}`;
  }
  return { json, marker };
}

function asMessageText(value: unknown): string | undefined {
  if (typeof value === "string") return value.length <= MAX_WEBSOCKET_MESSAGE_LENGTH ? value : undefined;
  if (Buffer.isBuffer(value)) {
    return value.byteLength <= MAX_WEBSOCKET_MESSAGE_LENGTH ? value.toString("utf8") : undefined;
  }
  if (value instanceof ArrayBuffer && value.byteLength <= MAX_WEBSOCKET_MESSAGE_LENGTH) {
    return Buffer.from(value).toString("utf8");
  }
  return undefined;
}

function identityKey(instrument: InstrumentIdentity): string {
  return JSON.stringify([instrument.exchange, instrument.symbol]);
}

export function createNativeFinnhubWebSocketFactory(): FinnhubWebSocketFactory | undefined {
  const webSocketConstructor = (globalThis as typeof globalThis & {
    WebSocket?: new (url: string) => FinnhubWebSocketLike;
  }).WebSocket;
  return typeof webSocketConstructor === "function"
    ? (url) => new webSocketConstructor(url)
    : undefined;
}

export class FinnhubWebSocketAdapter implements MarketDataStreamingProvider {
  readonly providerId = FINNHUB_PROVIDER_ID;
  readonly capabilities: ProviderCapabilityDescriptor;
  private readonly mappingsByInstrument = new Map<string, ProviderInstrumentMapping>();
  private readonly mappingsByProviderSymbol = new Map<string, ProviderInstrumentMapping>();
  private readonly clock: () => Date;
  private readonly random: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly maxReconnectAttempts: number;
  private readonly maxSubscriptions: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly entitlementByExchange = new Map<MarketDataExchange, FinnhubStreamingEntitlement>();
  private readonly subscriptions = new Map<string, { instrument: InstrumentIdentity; providerSymbol: string }>();
  private handlers: MarketDataStreamProviderHandlers | undefined;
  private socket: FinnhubWebSocketLike | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempts = 0;
  private running = false;
  private connecting = false;
  private socketOpen = false;
  private disabledReason: MarketDataStreamStatus["reason"] | undefined;
  private status: MarketDataStreamStatus = { state: "disabled", reason: "disabled", attempt: 0 };

  constructor(
    private readonly configuration: FinnhubWebSocketConfiguration,
    private readonly options: FinnhubWebSocketAdapterOptions = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? DEFAULT_RECONNECT_LIMIT;
    this.maxSubscriptions = options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;

    for (const rawMapping of configuration.mappings) {
      const validated = validateProviderInstrumentMapping(rawMapping);
      if (!validated.success || validated.mapping.providerId !== FINNHUB_PROVIDER_ID ||
          this.mappingsByInstrument.has(identityKey({
            exchange: validated.success ? validated.mapping.exchange : "NSE",
            symbol: validated.success ? validated.mapping.canonicalSymbol : "INVALID",
          })) ||
          (validated.success && this.mappingsByProviderSymbol.has(validated.mapping.providerInstrumentId))) {
        this.disabledReason = "invalid_configuration";
        break;
      }
      const mapping = validated.mapping;
      const key = identityKey({ exchange: mapping.exchange, symbol: mapping.canonicalSymbol });
      this.mappingsByInstrument.set(key, mapping);
      this.mappingsByProviderSymbol.set(mapping.providerInstrumentId, mapping);
    }
    if (this.disabledReason === undefined) {
      for (const evidence of configuration.entitlements ?? []) {
        if (!isValidEntitlement(evidence)) {
          this.disabledReason = "invalid_configuration";
          break;
        }
        this.entitlementByExchange.set(evidence.exchange, evidence);
      }
    }

    if (this.disabledReason === undefined) {
      if (!configuration.enabled) this.disabledReason = "disabled";
      else if (!configuration.token?.trim()) this.disabledReason = "missing_token";
      else if (this.mappingsByInstrument.size === 0 || this.entitlementByExchange.size === 0) {
        this.disabledReason = "provider_coverage_unverified";
      } else if (this.mappingsByInstrument.size > this.maxSubscriptions) {
        this.disabledReason = "invalid_configuration";
      } else if (!options.socketFactory && !createNativeFinnhubWebSocketFactory()) {
        this.disabledReason = "websocket_unavailable";
      } else if ([...this.mappingsByInstrument.values()].some((mapping) => !this.entitlementByExchange.has(mapping.exchange))) {
        this.disabledReason = "provider_coverage_unverified";
      }
    }
    if (this.disabledReason) this.status = { state: "disabled", reason: this.disabledReason, attempt: 0 };

    const mappedExchanges = new Set([...this.mappingsByInstrument.values()].map((mapping) => mapping.exchange));
    const enabled = this.disabledReason === undefined && configuration.enabled;
    this.capabilities = Object.freeze({
      adapterImplementation: { quotes: false, candles: false, streaming: true },
      credentialsConfigured: typeof configuration.token === "string" && configuration.token.trim().length > 0,
      authenticationEvidence: "not_probed",
      exchangeCoverage: {
        nse: mappedExchanges.has("NSE") ? "unverified" : "unsupported",
        bse: mappedExchanges.has("BSE") ? "unverified" : "unsupported",
      },
      mappingConfidence: this.mappingsByInstrument.size > 0 ? "explicit_but_unverified" : "unavailable",
      timestampSemantics: enabled ? "unverified" : "unavailable",
      timestampFreshness: enabled ? "not_attested" : "unavailable",
      rateLimits: "unknown",
      providerAvailability: enabled ? "configured" : "disabled",
      entitlement: enabled
        ? "operator_attested"
        : (configuration.entitlements?.length ?? 0) > 0
          ? "unverified"
          : "not_configured",
      quotes: "unsupported",
      candles: "unsupported",
      streaming: enabled ? "conditionally_available" : "unsupported",
      nse: enabled && mappedExchanges.has("NSE") && this.entitlementByExchange.has("NSE")
        ? "conditionally_available"
        : "unsupported",
      bse: enabled && mappedExchanges.has("BSE") && this.entitlementByExchange.has("BSE")
        ? "conditionally_available"
        : "unsupported",
      instrumentMapping: this.mappingsByInstrument.size > 0
        ? "explicit_per_instrument"
        : "unavailable",
      sourceTimestamp: enabled ? "provider_timestamp" : "unavailable",
      marketDepth: "unsupported",
    });
  }

  getStatus(): MarketDataStreamStatus {
    return { ...this.status };
  }

  async start(handlers: MarketDataStreamProviderHandlers): Promise<void> {
    if (this.running || this.disabledReason) {
      if (this.disabledReason) this.emitStatus({ state: "disabled", reason: this.disabledReason, attempt: 0 });
      return;
    }
    this.handlers = handlers;
    this.running = true;
    this.openConnection(false);
  }

  async subscribe(instrument: InstrumentIdentity): Promise<boolean> {
    if (this.disabledReason) return false;
    const key = identityKey(instrument);
    const mapping = this.mappingsByInstrument.get(key);
    if (!mapping) return false;
    if (this.subscriptions.has(key)) return true;
    if (this.subscriptions.size >= this.maxSubscriptions) return false;
    this.subscriptions.set(key, { instrument: { ...instrument }, providerSymbol: mapping.providerInstrumentId });
    if (this.socketOpen) this.sendSubscription("subscribe", mapping.providerInstrumentId);
    return true;
  }

  async unsubscribe(instrument: InstrumentIdentity): Promise<boolean> {
    if (this.disabledReason || this.configuration.unsubscribeVerified !== true) return false;
    const key = identityKey(instrument);
    const subscription = this.subscriptions.get(key);
    if (!subscription) return false;
    this.subscriptions.delete(key);
    if (this.socketOpen) this.sendSubscription("unsubscribe", subscription.providerSymbol);
    return true;
  }

  async close(): Promise<void> {
    this.running = false;
    this.connecting = false;
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const socket = this.socket;
    this.socket = undefined;
    this.socketOpen = false;
    if (socket) {
      try {
        socket.close(1000, "shutdown");
      } catch {
        // Shutdown is best-effort; do not expose provider errors or token-bearing URLs.
      }
    }
    this.emitStatus({ state: "closed", reason: "closed", attempt: this.reconnectAttempts });
  }

  private openConnection(reconnecting: boolean): void {
    if (!this.running || this.connecting || this.socket) return;
    const socketFactory = this.options.socketFactory ?? createNativeFinnhubWebSocketFactory();
    if (!socketFactory) {
      this.emitStatus({ state: "disabled", reason: "websocket_unavailable", attempt: this.reconnectAttempts });
      this.running = false;
      return;
    }
    this.connecting = true;
    this.emitStatus({
      state: reconnecting ? "reconnecting" : "connecting",
      attempt: this.reconnectAttempts,
    });
    let socket: FinnhubWebSocketLike;
    try {
      const url = new URL(FINNHUB_WEBSOCKET_URL);
      url.searchParams.set("token", this.configuration.token!.trim());
      socket = socketFactory(url.toString());
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket || !this.running) return;
      this.connecting = false;
      this.socketOpen = true;
      this.emitStatus({ state: "connected", attempt: this.reconnectAttempts });
      for (const subscription of this.subscriptions.values()) {
        this.sendSubscription("subscribe", subscription.providerSymbol);
      }
    });
    socket.addEventListener("message", (message) => {
      if (this.socket !== socket || !this.running) return;
      this.handleMessage(message, socket);
    });
    socket.addEventListener("error", () => {
      if (this.socket !== socket || !this.running) return;
      this.emitStatus({ state: "reconnecting", reason: "connection_failed", attempt: this.reconnectAttempts });
      try {
        socket.close();
      } catch {
        // The close handler below is invoked explicitly in case the transport omits it.
      }
      this.handleClose(socket);
    });
    socket.addEventListener("close", () => this.handleClose(socket));
  }

  private handleClose(socket: FinnhubWebSocketLike): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.socketOpen = false;
    this.connecting = false;
    if (!this.running) {
      this.emitStatus({ state: "closed", reason: "closed", attempt: this.reconnectAttempts });
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.running = false;
      this.emitStatus({ state: "error", reason: "reconnect_exhausted", attempt: this.reconnectAttempts });
      return;
    }
    this.reconnectAttempts += 1;
    const exponential = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (this.reconnectAttempts - 1));
    const randomValue = Math.min(1, Math.max(0, this.random()));
    const delayMs = Math.floor(Math.min(this.retryMaxMs, exponential * (0.5 + randomValue)));
    this.emitStatus({ state: "reconnecting", attempt: this.reconnectAttempts });
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = undefined;
      this.openConnection(true);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private sendSubscription(type: "subscribe" | "unsubscribe", providerSymbol: string): void {
    if (!this.socket || !this.socketOpen) return;
    try {
      this.socket.send(JSON.stringify({ type, symbol: providerSymbol }));
    } catch {
      this.emitStatus({ state: "reconnecting", reason: "connection_failed", attempt: this.reconnectAttempts });
      const socket = this.socket;
      try {
        socket.close();
      } catch {
        // The close handler below is invoked explicitly in case the transport omits it.
      }
      this.handleClose(socket);
    }
  }

  private handleMessage(message: unknown, socket: FinnhubWebSocketLike): void {
    if (!isRecord(message) || !("data" in message)) return;
    const text = asMessageText(message.data);
    if (text === undefined) return;
    const receivedAt = this.clock();
    if (!(receivedAt instanceof Date) || !Number.isFinite(receivedAt.getTime())) return;
    let parsed: unknown;
    let marker: string;
    try {
      const exact = preserveExactTradeNumbers(text);
      if (!exact) return;
      parsed = JSON.parse(exact.json) as unknown;
      marker = exact.marker;
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    if (parsed.type === "error") {
      this.handleProviderMessageError(socket);
      return;
    }
    if (parsed.type !== "trade" || !Array.isArray(parsed.data)) return;
    this.handleTrades(parsed.data, marker, receivedAt);
  }

  private handleTrades(data: readonly unknown[], marker: string, receivedAt: Date): void {
    const socket = this.socket;
    if (!socket) return;
    for (const item of data) {
      const trade = parseTrade(item, marker);
      if (!trade) continue;
      const mapping = this.mappingsByProviderSymbol.get(trade.s);
      if (!mapping || !this.subscriptions.has(identityKey({
        exchange: mapping.exchange,
        symbol: mapping.canonicalSymbol,
      }))) continue;
      const providerAt = new Date(trade.t);
      if (!Number.isFinite(providerAt.getTime()) || providerAt.getTime() > receivedAt.getTime()) continue;
      const price = decimalInrToPaise(trade.p);
      if (!price.success || price.paise <= 0) continue;
      const entitlement = this.entitlementByExchange.get(mapping.exchange);
      if (!entitlement) continue;
      const fingerprint = JSON.stringify([trade.s, trade.p, trade.t, trade.v, trade.c ?? []]);
      const event: MarketDataPriceEvent = {
        instrument: { exchange: mapping.exchange, symbol: mapping.canonicalSymbol },
        currency: "INR",
        pricePaise: price.paise,
        providerAt,
        receivedAt: new Date(receivedAt.getTime()),
        providerId: FINNHUB_PROVIDER_ID,
        providerInstrumentId: mapping.providerInstrumentId,
        dataMode: entitlement.dataMode,
        eventId: createHash("sha256").update(fingerprint).digest("hex"),
      };
      const handler = this.handlers?.onEvent;
      if (handler) void handler(event).catch(() => undefined);
    }
  }

  private handleProviderMessageError(socket: FinnhubWebSocketLike): void {
    if (this.socket !== socket) return;
    this.running = false;
    this.connecting = false;
    this.socketOpen = false;
    this.socket = undefined;
    try {
      socket.close();
    } catch {
      // Do not expose provider error details or allow a rejected token to reconnect-loop.
    }
    this.emitStatus({ state: "error", reason: "provider_error", attempt: this.reconnectAttempts });
  }


  private emitStatus(status: MarketDataStreamStatus): void {
    this.status = { ...status };
    this.handlers?.onStatus({ ...status });
  }
}

export function createFinnhubWebSocketAdapter(
  configuration: FinnhubWebSocketConfiguration,
  options?: FinnhubWebSocketAdapterOptions,
): FinnhubWebSocketAdapter {
  return new FinnhubWebSocketAdapter(configuration, options);
}
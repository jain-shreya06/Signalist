import {
  fetchMarketDataCandles,
  fetchMarketDataQuote,
  type HistoricalCandle,
  type HistoricalCandleRequest,
  type InstrumentIdentity,
  type MarketDataApiError,
  type MarketDataQuote,
} from "./market-data-api";

export type MarketDataLoadState<T, Request> = Readonly<{
  status: "idle" | "loading" | "loaded" | "error";
  request: Request | null;
  data: T | null;
  error: MarketDataApiError | Error | null;
}>;

export type MarketDataControllerSnapshot = Readonly<{
  quote: MarketDataLoadState<MarketDataQuote, InstrumentIdentity>;
  candles: MarketDataLoadState<readonly HistoricalCandle[], HistoricalCandleRequest>;
}>;

type MarketDataFetchers = Readonly<{
  quote: typeof fetchMarketDataQuote;
  candles: typeof fetchMarketDataCandles;
}>;

function idleState<T, Request>(): MarketDataLoadState<T, Request> {
  return { status: "idle", request: null, data: null, error: null };
}

function sameInstrument(left: InstrumentIdentity | null, right: InstrumentIdentity): boolean {
  return left?.exchange === right.exchange && left.symbol === right.symbol;
}

function sameCandleRequest(left: HistoricalCandleRequest | null, right: HistoricalCandleRequest): boolean {
  return sameInstrument(left, right) && left?.interval === right.interval && left?.from === right.from && left?.to === right.to;
}

export class MarketDataRequestController {
  private snapshot: MarketDataControllerSnapshot = {
    quote: idleState(),
    candles: idleState(),
  };
  private readonly listeners = new Set<() => void>();
  private quoteAbort: AbortController | null = null;
  private candlesAbort: AbortController | null = null;
  private quoteGeneration = 0;
  private candlesGeneration = 0;
  private readonly fetchers: MarketDataFetchers;

  constructor(fetchers: MarketDataFetchers = {
    quote: fetchMarketDataQuote,
    candles: fetchMarketDataCandles,
  }) {
    this.fetchers = fetchers;
  }

  getSnapshot = (): MarketDataControllerSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(next: MarketDataControllerSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  loadQuote(instrument: InstrumentIdentity): Promise<void> {
    this.quoteAbort?.abort();
    const abort = new AbortController();
    this.quoteAbort = abort;
    const generation = ++this.quoteGeneration;
    const previous = this.snapshot.quote;
    const retainedData = sameInstrument(previous.request, instrument) ? previous.data : null;
    this.publish({
      ...this.snapshot,
      quote: { status: "loading", request: instrument, data: retainedData, error: null },
    });

    return this.fetchers.quote(instrument, { signal: abort.signal }).then((data) => {
      if (generation !== this.quoteGeneration || abort.signal.aborted) return;
      this.quoteAbort = null;
      this.publish({
        ...this.snapshot,
        quote: { status: "loaded", request: instrument, data, error: null },
      });
    }).catch((error: unknown) => {
      if (generation !== this.quoteGeneration || abort.signal.aborted) return;
      this.quoteAbort = null;
      this.publish({
        ...this.snapshot,
        quote: { status: "error", request: instrument, data: null, error: error as Error },
      });
    });
  }

  loadCandles(request: HistoricalCandleRequest): Promise<void> {
    this.candlesAbort?.abort();
    const abort = new AbortController();
    this.candlesAbort = abort;
    const generation = ++this.candlesGeneration;
    const previous = this.snapshot.candles;
    const retainedData = sameCandleRequest(previous.request, request) ? previous.data : null;
    this.publish({
      ...this.snapshot,
      candles: { status: "loading", request, data: retainedData, error: null },
    });

    return this.fetchers.candles(request, { signal: abort.signal }).then((data) => {
      if (generation !== this.candlesGeneration || abort.signal.aborted) return;
      this.candlesAbort = null;
      this.publish({
        ...this.snapshot,
        candles: { status: "loaded", request, data, error: null },
      });
    }).catch((error: unknown) => {
      if (generation !== this.candlesGeneration || abort.signal.aborted) return;
      this.candlesAbort = null;
      this.publish({
        ...this.snapshot,
        candles: { status: "error", request, data: null, error: error as Error },
      });
    });
  }

  cancelQuote(): void {
    this.quoteAbort?.abort();
    this.quoteAbort = null;
    this.quoteGeneration += 1;
    this.publish({ ...this.snapshot, quote: idleState() });
  }

  cancelCandles(): void {
    this.candlesAbort?.abort();
    this.candlesAbort = null;
    this.candlesGeneration += 1;
    this.publish({ ...this.snapshot, candles: idleState() });
  }

  cancelAll(): void {
    this.quoteAbort?.abort();
    this.candlesAbort?.abort();
    this.quoteAbort = null;
    this.candlesAbort = null;
    this.quoteGeneration += 1;
    this.candlesGeneration += 1;
    this.publish({ quote: idleState(), candles: idleState() });
  }
}
import type { Request, RequestHandler } from "express";
import {
  isHistoricalInterval,
  isRepresentableUnixSeconds,
  validateExchange,
  validateInstrumentIdentity,
} from "../domain/market-data/market-data.validation.js";
import type {
  HistoricalCandle,
  NormalizedQuote,
} from "../domain/market-data/market-data.types.js";
import {
  MarketDataServiceError,
  type MarketDataService,
  type MarketDataServiceErrorCode,
} from "../services/market-data.service.js";

type VerifiedSession = { user: { id: string } } | null;

type MarketDataRouteDependencies = {
  getSession: (request: Request) => Promise<VerifiedSession>;
  marketDataService: MarketDataService;
};

export type MarketDataRouteHandlers = Readonly<{
  getQuote: RequestHandler;
  getCandles: RequestHandler;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function singleQueryValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function safeUnixSeconds(value: unknown): number | undefined {
  const text = singleQueryValue(value);
  if (!text || !/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return isRepresentableUnixSeconds(number) ? number : undefined;
}

function quoteResponse(quote: NormalizedQuote): Record<string, unknown> {
  return {
    exchange: quote.exchange,
    symbol: quote.symbol,
    currency: quote.currency,
    providerId: quote.providerId,
    providerAt: quote.providerAt?.toISOString() ?? null,
    fetchedAt: quote.fetchedAt.toISOString(),
    dataMode: quote.dataMode,
    freshness: quote.freshness,
    ...(quote.freshness === "stale" && quote.staleReason
      ? { staleReason: quote.staleReason }
      : {}),
    lastTradedPricePaise: quote.lastTradedPricePaise,
    openPaise: quote.openPaise,
    highPaise: quote.highPaise,
    lowPaise: quote.lowPaise,
    previousClosePaise: quote.previousClosePaise,
    volume: quote.volume,
  };
}

function candleResponse(candle: HistoricalCandle): Record<string, unknown> {
  return {
    exchange: candle.exchange,
    symbol: candle.symbol,
    currency: candle.currency,
    timestamp: candle.timestamp.toISOString(),
    interval: candle.interval,
    openPaise: candle.openPaise,
    highPaise: candle.highPaise,
    lowPaise: candle.lowPaise,
    closePaise: candle.closePaise,
    volume: candle.volume,
    providerId: candle.providerId,
    dataMode: candle.dataMode,
  };
}

const HTTP_ERROR_MAP: Readonly<
  Partial<Record<MarketDataServiceErrorCode, { status: number; error: string }>>
> = {
  INVALID_INSTRUMENT: { status: 400, error: "invalid_instrument" },
  INVALID_CANDLE_INTERVAL: { status: 400, error: "invalid_candle_interval" },
  UNSUPPORTED_INSTRUMENT: { status: 404, error: "unsupported_instrument" },
  PROVIDER_MAPPING_NOT_FOUND: { status: 404, error: "provider_mapping_not_found" },
  ENTITLEMENT_UNVERIFIED: { status: 503, error: "market_data_entitlement_unverified" },
  PROVIDER_CONFIGURATION_INVALID: { status: 503, error: "market_data_provider_configuration_invalid" },
  PROVIDER_AUTHENTICATION_FAILED: { status: 502, error: "market_data_provider_authentication_failed" },
  PROVIDER_TIMEOUT: { status: 503, error: "market_data_provider_timeout" },
  PROVIDER_UNAVAILABLE: { status: 503, error: "market_data_unavailable" },
  PROVIDER_RATE_LIMITED: { status: 429, error: "provider_rate_limited" },
  MALFORMED_PROVIDER_RESPONSE: { status: 502, error: "provider_response_malformed" },
  QUOTE_UNAVAILABLE: { status: 404, error: "quote_unavailable" },
  CANDLE_UNAVAILABLE: { status: 404, error: "candle_unavailable" },
  INVALID_CANDLE_RANGE: { status: 400, error: "invalid_candle_range" },
  CANDLE_RANGE_TOO_LARGE: { status: 400, error: "candle_range_too_large" },
  UNSUPPORTED_CANDLE_RESOLUTION: { status: 400, error: "unsupported_candle_resolution" },
};

export function createMarketDataRouteHandlers(
  dependencies: MarketDataRouteDependencies,
): MarketDataRouteHandlers {
  async function requireSession(request: Request, response: Parameters<RequestHandler>[1]): Promise<boolean> {
    try {
      const session = await dependencies.getSession(request);
      if (!session?.user?.id) {
        response.status(401).json({ error: "unauthorized" });
        return false;
      }
      return true;
    } catch {
      response.status(503).json({ error: "market_data_unavailable" });
      return false;
    }
  }

  const getQuote: RequestHandler = async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (!await requireSession(request, response)) return;

    if (!isRecord(request.query)) {
      response.status(400).json({ error: "invalid_instrument" });
      return;
    }
    const exchange = singleQueryValue(request.query.exchange);
    const symbol = singleQueryValue(request.query.symbol);
    if (!exchange || !symbol) {
      response.status(400).json({ error: "invalid_instrument" });
      return;
    }
    const exchangeResult = validateExchange(exchange);
    const identity = validateInstrumentIdentity({
      exchange: exchangeResult.success ? exchangeResult.exchange : exchange,
      symbol,
    });
    if (!identity.success) {
      response.status(400).json({ error: "invalid_instrument" });
      return;
    }

    try {
      const quote = await dependencies.marketDataService.fetchQuote(identity.instrument);
      response.status(200).json(quoteResponse(quote));
    } catch (error) {
      if (error instanceof MarketDataServiceError) {
        const mapped = HTTP_ERROR_MAP[error.code];
        response.status(mapped?.status ?? 503).json({ error: mapped?.error ?? "market_data_unavailable" });
        return;
      }
      response.status(503).json({ error: "market_data_unavailable" });
    }
  };

  const getCandles: RequestHandler = async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (!await requireSession(request, response)) return;

    if (!isRecord(request.query)) {
      response.status(400).json({ error: "invalid_instrument" });
      return;
    }
    const exchange = singleQueryValue(request.query.exchange);
    const symbol = singleQueryValue(request.query.symbol);
    const interval = singleQueryValue(request.query.interval);
    const from = safeUnixSeconds(request.query.from);
    const to = safeUnixSeconds(request.query.to);
    if (!exchange || !symbol) {
      response.status(400).json({ error: "invalid_instrument" });
      return;
    }
    const exchangeResult = validateExchange(exchange);
    const identity = validateInstrumentIdentity({
      exchange: exchangeResult.success ? exchangeResult.exchange : exchange,
      symbol,
    });
    if (!identity.success) {
      response.status(400).json({ error: "invalid_instrument" });
      return;
    }
    if (!interval || !isHistoricalInterval(interval)) {
      response.status(400).json({ error: "invalid_candle_interval" });
      return;
    }
    if (from === undefined || to === undefined || to <= from) {
      response.status(400).json({ error: "invalid_candle_range" });
      return;
    }

    try {
      const candles = await dependencies.marketDataService.fetchCandles(
        identity.instrument,
        interval,
        { from, to },
      );
      response.status(200).json(candles.map(candleResponse));
    } catch (error) {
      if (error instanceof MarketDataServiceError) {
        const mapped = HTTP_ERROR_MAP[error.code];
        response.status(mapped?.status ?? 503).json({ error: mapped?.error ?? "market_data_unavailable" });
        return;
      }
      response.status(503).json({ error: "market_data_unavailable" });
    }
  };

  return { getQuote, getCandles };
}

export const MARKET_DATA_EXCHANGES = ["NSE", "BSE"] as const;
export type MarketDataExchange = (typeof MARKET_DATA_EXCHANGES)[number];

export type ProviderCapabilityStatus = "conditionally_available" | "unsupported";
export type ProviderExchangeEvidence = "claimed" | "verified" | "unverified" | "unsupported";
export type ProviderCapabilityDescriptor = Readonly<{
  adapterImplementation: Readonly<{
    quotes: boolean;
    candles: boolean;
    streaming: boolean;
  }>;
  credentialsConfigured: boolean;
  authenticationEvidence: "observed_for_single_request" | "not_observed" | "not_probed";
  exchangeCoverage: Readonly<{
    nse: ProviderExchangeEvidence;
    bse: ProviderExchangeEvidence;
  }>;
  mappingConfidence: "explicit_but_unverified" | "unavailable";
  timestampSemantics: "provider_defined" | "operator_attested" | "unverified" | "unavailable";
  timestampFreshness: "independently_attested" | "not_attested" | "unverified" | "unavailable";
  rateLimits: "known" | "unknown";
  providerAvailability: "configured" | "unconfigured" | "disabled" | "not_probed";
  entitlement: "operator_attested" | "unverified" | "not_configured";
  quotes: ProviderCapabilityStatus;
  candles: ProviderCapabilityStatus;
  streaming: ProviderCapabilityStatus;
  nse: ProviderCapabilityStatus;
  bse: ProviderCapabilityStatus;
  instrumentMapping: "explicit_per_instrument" | "unavailable";
  sourceTimestamp: "provider_timestamp" | "operator_attestation_required" | "unavailable";
  marketDepth: "unsupported";
}>;

export type MarketDataCurrency = "INR";
export type DataMode = "realtime" | "delayed";
export type HistoricalDataMode = "realtime" | "delayed" | "end_of_day";
export type FreshnessState = "fresh" | "stale" | "unavailable";
export type HistoricalFreshness = Exclude<FreshnessState, "unavailable">;
export type QuoteStaleReason =
  | "provider_timeout"
  | "provider_unavailable"
  | "provider_rate_limited"
  | "quote_unavailable";
export type VolumeUnit = "SHARES";

export type HistoricalInterval =
  | "1m"
  | "5m"
  | "15m"
  | "30m"
  | "1h"
  | "1d"
  | "1w"
  | "1mo";

export type InstrumentIdentity = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
}>;

export type MarketVolume = Readonly<{
  value: number;
  unit: VolumeUnit;
}>;

type QuoteMetadata = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
  currency: MarketDataCurrency;
  providerId: string;
  fetchedAt: Date;
}>;

export type AvailableQuote = QuoteMetadata &
  Readonly<{
    providerAt: Date;
    freshness: "fresh" | "stale";
    staleReason?: QuoteStaleReason;
    dataMode: DataMode;
    lastTradedPricePaise: number;
    openPaise: number;
    highPaise: number;
    lowPaise: number;
    previousClosePaise: number;
    volume: MarketVolume;
  }>;

export type UnavailableQuote = QuoteMetadata &
  Readonly<{
    providerAt: null;
    freshness: "unavailable";
    dataMode: DataMode;
    lastTradedPricePaise: null;
    openPaise: null;
    highPaise: null;
    lowPaise: null;
    previousClosePaise: null;
    volume: null;
  }>;

export type NormalizedQuote = AvailableQuote | UnavailableQuote;

export type MarketDataPriceEvent = Readonly<{
  instrument: InstrumentIdentity;
  currency: MarketDataCurrency;
  pricePaise: number;
  providerAt: Date;
  receivedAt: Date;
  providerId: string;
  providerInstrumentId?: string;
  dataMode: DataMode;
  eventId: string;
}>;

export type HistoricalCandle = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
  currency: MarketDataCurrency;
  timestamp: Date;
  fetchedAt: Date;
  interval: HistoricalInterval;
  openPaise: number;
  highPaise: number;
  lowPaise: number;
  closePaise: number;
  volume: MarketVolume;
  providerId: string;
  providerInstrumentId?: string;
  dataMode: HistoricalDataMode;
  freshness: HistoricalFreshness;
}>;

export type ProviderInstrumentMapping = Readonly<{
  providerId: string;
  exchange: MarketDataExchange;
  canonicalSymbol: string;
  providerInstrumentId: string;
}>;

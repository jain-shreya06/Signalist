import type {
  DataMode,
  HistoricalDataMode,
  HistoricalInterval,
  MarketDataExchange,
  ProviderInstrumentMapping,
} from "../../domain/market-data/market-data.types.js";

export type FinnhubTimestampUnit = "unix_seconds" | "unix_milliseconds";

export type FinnhubEntitlementEvidence = Readonly<{
  status: "verified";
  /** Manual, server-side evidence for the actual account/plan entitlement. */
  sourceUrl: string;
  verifiedAt: string;
  verifiedBy: string;
  accountPlan: string;
  exchange: MarketDataExchange;
  capability: "quote" | "historical";
  dataMode: DataMode | HistoricalDataMode;
  /** Required, validated historical capability attestation; ignored for quote evidence. */
  supportedIntervals?: readonly HistoricalInterval[];
}>;

export type FinnhubEntitlement =
  | Readonly<{ status: "unverified"; reason: "finnhub_nse_bse_entitlement_not_verified" }>
  | FinnhubEntitlementEvidence;

export type FinnhubQuoteConfiguration = Readonly<{
  providerTimestampUnit: FinnhubTimestampUnit;
  dataMode: DataMode;
  freshness: "fresh" | "stale";
  volumeUnit: "SHARES";
  entitlement: FinnhubEntitlement;
}>;

export type FinnhubCandleConfiguration = Readonly<{
  providerTimestampUnit: FinnhubTimestampUnit;
  dataMode: HistoricalDataMode;
  volumeUnit: "SHARES";
  resolutionMap: Readonly<Partial<Record<HistoricalInterval, string>>>;
  entitlement: FinnhubEntitlement;
  /** Must match the plan named in the historical entitlement evidence. */
  verifiedAccountPlan?: string;
  /** Optional configured provider limit in elapsed seconds; ranges are not split. */
  maxRangeSeconds?: number;
}>;

export type FinnhubAdapterConfiguration = Readonly<{
  baseUrl: string;
  token: string;
  mappings: readonly ProviderInstrumentMapping[];
  quote?: FinnhubQuoteConfiguration;
  quoteFallback?: FinnhubQuoteConfiguration;
  candle?: FinnhubCandleConfiguration;
}>;

export type FinnhubQuoteResponse = Readonly<{
  c?: unknown;
  h?: unknown;
  l?: unknown;
  o?: unknown;
  pc?: unknown;
  t?: unknown;
  v?: unknown;
  dp?: unknown;
  d?: unknown;
}>;

export type FinnhubCandleResponse = Readonly<{
  c?: readonly unknown[];
  h?: readonly unknown[];
  l?: readonly unknown[];
  o?: readonly unknown[];
  t?: readonly unknown[];
  v?: readonly unknown[];
  s?: unknown;
}>;

export type FinnhubAdapterError =
  | "missing_token"
  | "missing_quote_configuration"
  | "missing_candle_configuration"
  | "unsupported_exchange"
  | "unsupported_instrument"
  | "malformed_mapping_configuration"
  | "duplicate_mapping"
  | "mapping_configuration_conflict"
  | "provider_instrument_id_conflict"
  | "malformed_provider_response"
  | "quote_unavailable"
  | "candle_unavailable"
  | "invalid_candle_range"
  | "candle_range_too_large"
  | "provider_configuration_invalid"
  | "unsupported_candle_resolution"
  | "provider_http_error"
  | "provider_rate_limited"
  | "provider_timeout"
  | "provider_authentication_error"
  | "entitlement_unverified";

export type FinnhubInstrument = Readonly<{
  exchange: MarketDataExchange;
  symbol: string;
}>;

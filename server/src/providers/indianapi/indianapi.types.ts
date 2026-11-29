import type { DataMode, MarketDataExchange } from "../../domain/market-data/market-data.types.js";

export type IndianApiInstrumentMapping = Readonly<{
  exchange: MarketDataExchange;
  canonicalSymbol: string;
  companyName: string;
  providerTickerId: string;
}>;

export type IndianApiQuoteFieldPaths = Readonly<{
  open: string;
  high: string;
  low: string;
  previousClose: string;
  volume: string;
  providerAt: string;
}>;

export type IndianApiQuoteConfiguration = Readonly<{
  fieldPaths: IndianApiQuoteFieldPaths;
  volumeUnit: "SHARES";
  dataMode: DataMode;
  realtimeEntitlementVerified: boolean;
  providerTimestampSemanticsVerified: boolean;
}>;

export type IndianApiAdapterConfiguration = Readonly<{
  apiKey: string;
  baseUrl: string;
  mappings: readonly IndianApiInstrumentMapping[];
  quote?: IndianApiQuoteConfiguration;
  configurationError?: "malformed_mapping_configuration" | "provider_configuration_invalid";
  fetchImpl?: typeof fetch;
  clock?: () => Date;
  timeoutMs?: number;
}>;

export type IndianApiAdapterError =
  | "missing_token"
  | "missing_quote_configuration"
  | "unsupported_instrument"
  | "malformed_mapping_configuration"
  | "duplicate_mapping"
  | "mapping_configuration_conflict"
  | "provider_instrument_id_conflict"
  | "provider_configuration_invalid"
  | "provider_authentication_error"
  | "provider_rate_limited"
  | "provider_timeout"
  | "provider_http_error"
  | "provider_unavailable"
  | "malformed_provider_response"
  | "quote_unavailable"
  | "candle_unavailable"
  | "unsupported_candle_resolution"
  | "entitlement_unverified";
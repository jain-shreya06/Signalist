import type {
  HistoricalCandle,
  InstrumentIdentity,
  NormalizedQuote,
  ProviderCapabilityDescriptor,
} from "../domain/market-data/market-data.types.js";
import type { MarketDataProvider, MarketDataProviderResult } from "../services/market-data.service.js";
import {
  createIndianApiMarketDataProvider,
  parseIndianApiInstrumentMappings,
  parseIndianApiQuoteConfiguration,
} from "./indianapi/index.js";

function createUnavailableMarketDataProvider(
  error: "entitlement_unverified" | "provider_configuration_invalid",
): MarketDataProvider {
  const capabilities: ProviderCapabilityDescriptor = Object.freeze({
    adapterImplementation: { quotes: false, candles: false, streaming: false },
    credentialsConfigured: false,
    authenticationEvidence: "not_probed",
    exchangeCoverage: { nse: "unsupported", bse: "unsupported" },
    mappingConfidence: "unavailable",
    timestampSemantics: "unavailable",
    timestampFreshness: "unavailable",
    rateLimits: "unknown",
    providerAvailability: "disabled",
    entitlement: "unverified",
    quotes: "unsupported",
    candles: "unsupported",
    streaming: "unsupported",
    nse: "unsupported",
    bse: "unsupported",
    instrumentMapping: "unavailable",
    sourceTimestamp: "unavailable",
    marketDepth: "unsupported",
  });
  return {
    capabilities,
    async fetchQuote(
      _instrument: InstrumentIdentity,
    ): Promise<MarketDataProviderResult<NormalizedQuote>> {
      return { success: false, error };
    },
    async fetchCandles(
      _instrument: InstrumentIdentity,
    ): Promise<MarketDataProviderResult<readonly HistoricalCandle[]>> {
      return { success: false, error };
    },
  };
}

function validBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.username && !url.password &&
      !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function createConfiguredMarketDataProvider(
  environment: NodeJS.ProcessEnv = process.env,
): MarketDataProvider {
  const providerName = (environment.MARKET_DATA_PROVIDER ?? "indianapi").trim().toLowerCase();
  if (providerName === "unavailable") return createUnavailableMarketDataProvider("entitlement_unverified");
  if (providerName !== "indianapi") {
    return createUnavailableMarketDataProvider(providerName === "finnhub"
      ? "entitlement_unverified"
      : "provider_configuration_invalid");
  }

  const baseUrl = environment.INDIAN_API_BASE_URL?.trim() || "https://stock.indianapi.in";
  const mappings = parseIndianApiInstrumentMappings(environment.INDIAN_API_INSTRUMENT_MAPPINGS);
  const quote = parseIndianApiQuoteConfiguration(
    environment.INDIAN_API_QUOTE_FIELD_PATHS,
    environment.INDIAN_API_QUOTE_DATA_MODE,
    environment.INDIAN_API_REALTIME_ENTITLEMENT_VERIFIED,
    environment.INDIAN_API_VOLUME_UNIT,
    environment.INDIAN_API_QUOTE_TIMESTAMP_SEMANTICS_VERIFIED,
  );
  const configurationError = !validBaseUrl(baseUrl)
    ? "provider_configuration_invalid"
    : !mappings.success
      ? "malformed_mapping_configuration"
      : !quote.success
        ? "provider_configuration_invalid"
        : undefined;

  return createIndianApiMarketDataProvider({
    apiKey: environment.INDIAN_API_KEY ?? "",
    baseUrl,
    mappings: mappings.success ? mappings.mappings : [],
    quote: quote.success ? quote.quote : undefined,
    configurationError,
  });
}
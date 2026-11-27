import { validateInstrumentIdentity, normalizeSymbol, validateExchange } from "./market-data.validation.js";
import type { ProviderInstrumentMapping } from "./market-data.types.js";

export type ProviderMappingResult =
  | { success: true; providerInstrumentId: string }
  | {
      success: false;
      error:
        | "unsupported_instrument"
        | "malformed_mapping_configuration"
        | "duplicate_mapping"
        | "mapping_configuration_conflict"
        | "provider_instrument_id_conflict";
    };

export function validateProviderInstrumentMapping(
  mapping: unknown,
): { success: true; mapping: ProviderInstrumentMapping } | { success: false; error: "invalid_provider_mapping" } {
  if (typeof mapping !== "object" || mapping === null || Array.isArray(mapping)) {
    return { success: false, error: "invalid_provider_mapping" };
  }
  const record = mapping as Record<string, unknown>;
  const instrument = validateInstrumentIdentity({
    exchange: record.exchange,
    symbol: record.canonicalSymbol,
  });
  const providerId = typeof record.providerId === "string" ? record.providerId.trim() : "";
  const providerInstrumentId =
    typeof record.providerInstrumentId === "string"
      ? record.providerInstrumentId.trim()
      : "";

  if (!instrument.success || !providerId || !providerInstrumentId) {
    return { success: false, error: "invalid_provider_mapping" };
  }
  const symbol = normalizeSymbol(record.canonicalSymbol);
  const exchange = validateExchange(record.exchange);
  if (!symbol.success || !exchange.success) {
    return { success: false, error: "invalid_provider_mapping" };
  }

  return {
    success: true,
    mapping: {
      providerId,
      exchange: exchange.exchange,
      canonicalSymbol: symbol.symbol,
      providerInstrumentId,
    },
  };
}

export function resolveProviderInstrument(
  mappings: readonly unknown[],
  providerId: unknown,
  exchange: unknown,
  symbol: unknown,
): ProviderMappingResult {
  const instrument = validateInstrumentIdentity({ exchange, symbol });
  if (!instrument.success || typeof providerId !== "string" || !providerId.trim()) {
    return { success: false, error: "unsupported_instrument" };
  }

  if (!Array.isArray(mappings)) {
    return { success: false, error: "malformed_mapping_configuration" };
  }

  const keys = new Map<string, string>();
  const providerInstrumentOwners = new Map<string, string>();
  for (const value of mappings) {
    const mappingResult = validateProviderInstrumentMapping(value);
    if (!mappingResult.success) {
      return { success: false, error: "malformed_mapping_configuration" };
    }
    const mapping = mappingResult.mapping;
    const key = JSON.stringify([
      mapping.providerId,
      mapping.exchange,
      mapping.canonicalSymbol,
    ]);
    const ownerKey = JSON.stringify([
      mapping.providerId,
      mapping.exchange,
      mapping.canonicalSymbol,
    ]);
    const existingOwner = providerInstrumentOwners.get(
      JSON.stringify([mapping.providerId, mapping.providerInstrumentId]),
    );
    if (existingOwner !== undefined && existingOwner !== ownerKey) {
      return { success: false, error: "provider_instrument_id_conflict" };
    }
    providerInstrumentOwners.set(
      JSON.stringify([mapping.providerId, mapping.providerInstrumentId]),
      ownerKey,
    );
    const existing = keys.get(key);
    if (existing !== undefined) {
      return existing === mapping.providerInstrumentId
        ? { success: false, error: "duplicate_mapping" }
        : { success: false, error: "mapping_configuration_conflict" };
    }
    keys.set(key, mapping.providerInstrumentId);
  }

  const key = JSON.stringify([
    providerId.trim(),
    instrument.instrument.exchange,
    instrument.instrument.symbol,
  ]);
  const providerInstrumentId = keys.get(key);
  if (providerInstrumentId !== undefined) {
    return { success: true, providerInstrumentId };
  }
  return { success: false, error: "unsupported_instrument" };
}

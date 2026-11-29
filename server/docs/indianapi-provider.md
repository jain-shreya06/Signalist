# IndianAPI market-data provider

## Configuration and secret handling

The active Express app selects its backend provider through `MARKET_DATA_PROVIDER`; the default is `indianapi`, and `unavailable` explicitly keeps the fail-closed provider. Unknown names and a `finnhub` selection currently return an unavailable provider; the Finnhub adapter is preserved but is not wired into this REST provider factory. Signalist never silently switches providers. `server/src/environment.ts` loads the repository-root `.env` before `server/src/app.ts` creates the provider.

`INDIAN_API_KEY` is read only by the backend and sent in the `X-Api-Key` request header. It is not logged, included in responses, or exposed to the Vite client. The tracked `.env.example` contains only an empty key placeholder. Do not edit or commit a real `.env` value.

The documented REST request is `GET https://stock.indianapi.in/stock?name=<company-name>`. `INDIAN_API_BASE_URL` may override the HTTPS origin; the adapter requests `/stock` on that origin and rejects redirects to avoid forwarding the secret to another host. Requests are on demand only, have an 8-second default timeout (maximum 30 seconds), and are not made on server startup. HTTP authentication errors, 429 responses, other HTTP errors, timeouts, network failures, empty/oversized bodies, duplicate JSON keys, and malformed JSON map to sanitized provider errors; no response body or header is logged. Requests are not retried automatically.

## Response evidence, instrument mapping, and quote status

The previously retrieved response excerpt confirms `currentPrice.NSE` and `currentPrice.BSE` as exchange-specific decimal strings; the sample prices are illustrative only and are not current-price claims. `stockTechnicalData` is a separate array containing entries such as `days`, `bsePrice`, and `nsePrice`; these values are not interpreted as latest quotes or historical candles.

The supplied response evidence identifies `companyProfile.peerCompanyList[0].tickerId` as a peer-company ID, not the main company's ID. `exchangeCodeBSE` and `exchangeCodeNSE` appear within the company profile, but their association with the main stock's exchange-specific identity is not established. The adapter never searches peer entries or uses those exchange-code fields. It compares only an explicitly configured provider ID against a root-level response `tickerId`; an operator must independently confirm that the root ID identifies the mapped main company and the intended listing before adding a mapping. NSE and BSE mappings remain separate, with no built-in company list, fuzzy matching, or TCS special case.

IndianAPI accepts a company-name lookup, so `INDIAN_API_INSTRUMENT_MAPPINGS` remains an explicit JSON array of `exchange`, `canonicalSymbol`, `companyName`, and expected root `providerTickerId`. This mapping is not inferred from display names or the profile's exchange codes. Missing, duplicate, conflicting, or unconfirmed mappings fail closed.

The response confirms exchange prices, and the documentation describes quote-related fields such as open/high/low, volume, previous close, percent change, and year range. Exact paths for all fields and volume units are not established by the evidence available here. No quote-observation timestamp is established. `statementDate` and `endDate` belong to financial statements and are never accepted as quote timestamps; neither retrieval time nor technical-data dates substitute for a provider observation time.

`INDIAN_API_QUOTE_FIELD_PATHS`, `INDIAN_API_QUOTE_DATA_MODE`, and `INDIAN_API_VOLUME_UNIT` remain unset by default. Quote configuration also requires `INDIAN_API_QUOTE_TIMESTAMP_SEMANTICS_VERIFIED=true`, an operator attestation to be used only after confirming the configured field is the provider's quote-observation time. Known statement, company-profile, peer, technical-data, news, and management paths are rejected. The adapter requires complete fields, validates timestamp syntax and freshness through existing validators, and preserves retrieval time separately; until these fields and semantics are confirmed, no usable quote request is made.

`INDIAN_API_QUOTE_DATA_MODE` must be explicitly `realtime` or `delayed`. `realtime` additionally requires `INDIAN_API_REALTIME_ENTITLEMENT_VERIFIED=true`; this is an operator attestation, not proof from an HTTP success or marketing language, and remains `false` by default. Percentage change, net change, year high, and year low are not part of Signalist's current quote contract.

## Historical data, depth, and streaming

IndianAPI documents `/historical_data` with `stock_name`, period values such as `1m`, `6m`, `1yr`, `3yr`, `5yr`, `10yr`, or `max`, and filters including `price`. The documentation does not establish a timestamped OHLCV candle response with Signalist's intervals and arbitrary `from`/`to` range contract. `fetchCandles` therefore returns the existing explicit unavailable result. The adapter does not invent an endpoint, intervals, candles, or quotes-as-candles.

The stock API overview mentions market depth, but does not establish a response structure suitable for a Signalist depth contract; no depth feature is enabled. The reviewed official IndianAPI documentation does not describe WebSocket/streaming authentication, subscriptions, events, or lifecycle behavior. No IndianAPI stream adapter or connection is created. The existing Finnhub WebSocket adapter and provider-independent ingestion boundary are preserved; the active runtime still passes empty Finnhub mappings/entitlements and does not establish NSE/BSE streaming access.

## Cache and rate limits

The existing injectable `QuoteCache` remains the only cache. The default is bounded, process-local memory (500 entries); the market-data service uses a 45-second quote TTL, a 5-minute maximum stale window, and in-process per-instrument request coalescing. Cache keys include provider ID, exchange, and canonical symbol. Only validated available quotes enter the quote cache; source `providerAt` and retrieval `fetchedAt` remain distinct. Stale fallback never refreshes source time. This is not cross-process consistent, and candle caching is not implemented. Redis remains postponed.

The official reference reviewed does not specify a request quota or account-specific rate limit. Signalist does not poll, schedule, retry, or call a provider on startup; user-triggered requests are subject to the plan's actual limits. HTTP 429 becomes a rate-limited market-data error.

## Existing dependent functionality

| Feature/path | Previous limitation | What changed | Current status |
| --- | --- | --- | --- |
| Authenticated quote route | App always used the unavailable provider | Added backend provider selection and the IndianAPI adapter; no request is made until complete quote paths/timestamp and explicit instrument mapping are configured | Partially supported |
| Historical candles | Provider was unavailable/unverified | IndianAPI's documented historical endpoint does not match the candle interval/date-range contract | Unavailable |
| Watchlist prices | No verified timestamped REST quote and no confirmed IndianAPI stream | Task 6 adds persisted-membership authorization, cache snapshots, and normalized Socket.IO presentation; it does not poll IndianAPI or treat REST success as streaming | Partially supported |
| Holdings and portfolio value | No user-facing holdings valuation | A user-scoped holdings view now shows persisted quantity, reservations, and aggregate cost basis; it does not mark positions to market or calculate total portfolio value | Holdings supported; valuation unavailable |
| Market-order reference price | Requires an eligible exchange session and fresh, verified real-time quote evidence; the active app has no configured exchange-session calendar | Existing eligibility checks remain; the session gate, incomplete provider schema, and unverified entitlement prevent eligibility | Unavailable |
| Limit-order evaluation | No automatic evaluator | Task 10 adds durable market-event fanout and conditional standalone LIMIT evaluation using existing transaction services; worker is disabled by default and prerequisites remain unverified | Integrated but conditional |
| Stop-loss evaluation | No automatic evaluator | Task 10 adds conditional standalone SELL STOP_LOSS evaluation; bracket children remain inactive | Integrated but conditional |
| Bracket evaluation | Parent-fill activation and child/OCO evaluation are not implemented | Existing parent/child structure is preserved; no activation, fill, or OCO processing added | Unavailable |
| Price-alert evaluation | A validated manual evaluation boundary existed | Task 10 connects accepted normalized events to durable alert-evaluation jobs and existing revision-checked trigger persistence | Integrated but conditional |
| Notifications | Existing genuine transactional order/alert events only | Genuine alert-trigger notifications use the existing trigger transaction; Socket.IO delivery remains best-effort | Integrated but conditional |
| Quote cache | Existing bounded in-memory cache and local request coalescing | Reused without another cache or background refresh | Implemented |
| Streaming | Finnhub stream is disabled without mappings/entitlement; IndianAPI streaming is not documented | No IndianAPI stream or connection added | Not verified |
| Provider health reporting | Health/readiness endpoints do not report provider entitlement or provider connectivity | No provider health claim added | Unavailable |

Orders remain paper-trading only, existing transaction/idempotency/reservation safeguards remain authoritative, and no quote changes mutate cash, positions, trades, or orders. The client now includes market-order submission and a user-scoped holdings view, but it does not treat a quote as execution approval or invent market value, fees, taxes, or P&L. Automatic order/alert processing remains unavailable unless the worker, provider evidence, exchange calendar, and transaction prerequisites are all satisfied. See `server/docs/day-2-task-10-persistent-order-queue.md`.

## Capability assessment

The provider boundary exposes both adapter/configuration state and evidence state: implemented REST/stream adapters, whether credentials are configured, whether authentication has been observed, mapped exchanges versus verified coverage, explicit-but-unverified mapping confidence, endpoint support, entitlement evidence, timestamp semantics, independent freshness attestation, market depth, and rate-limit knowledge. `configured` does not mean a live connection or request was probed, and `conditionally_available` is not a coverage assertion. Explicit per-instrument mapping, provider response validation, timestamp evidence, and data-mode checks remain mandatory on every request. Current descriptors do not assert independently verified NSE/BSE coverage and mark rate limits unknown. IndianAPI's `observed_for_single_request` records only the previously successful authenticated TCS quote request; it does not establish that current credentials work, nor broader entitlement, coverage, or quote reliability. Unsupported capabilities return the existing explicit provider errors; providers that do not declare a descriptor remain unknown and are not treated as capable. IndianAPI reports quote capability as conditional only for exchanges with an explicit configured mapping and quote configuration; candles/streaming/depth remain unsupported, and quote timestamp semantics require operator attestation. The configured Finnhub stream is represented separately from REST quote/candle capability and remains disabled without configured mapping and entitlement.

| Capability | Assessment | Evidence and limitation |
| --- | --- | --- |
| NSE current quote | Partially supported | `currentPrice.NSE` is a confirmed exchange-specific decimal string; Signalist cannot form a complete fresh quote without the other required fields and a provider observation timestamp. |
| BSE current quote | Partially supported | `currentPrice.BSE` is a confirmed exchange-specific decimal string; the same timestamp and complete-contract limitations apply. |
| Main-company instrument identity | Unsupported/unverified | The observed `peerCompanyList[].tickerId` identifies a peer; the association of profile exchange codes and any root identifier with the requested main-company listing is not established by the available evidence. |
| Exchange-specific provider mapping | Partially supported | Quote values are keyed separately by NSE and BSE, and Signalist requires distinct explicit mapping entries; a verified provider identifier for each main-company listing is still needed. |
| Provider observation timestamp | Unsupported/unverified | No quote timestamp is established. Financial statement `statementDate` and `endDate`, technical-data entries, and server retrieval time are not substitutes. |
| Quote volume and units | Partially supported | Documentation describes volume, but the exact response path and unit are not confirmed; the adapter requires an explicit confirmed `SHARES` unit. |
| Historical OHLC candles | Unsupported | `/historical_data` is documented, but its periods/filters do not establish Signalist's timestamped OHLCV interval and range contract. `stockTechnicalData` is not used as candles. |
| WebSocket streaming | Unsupported/unverified | Reviewed documentation does not establish authentication, subscriptions, message formats, or lifecycle semantics; no IndianAPI stream is enabled. |
| Market depth | Unsupported/unverified | The overview mentions depth, but a response schema and supported contract are not established. |
| Rate limits and account entitlement | Unsupported/unverified | One authenticated TCS quote request previously succeeded, which demonstrates connectivity for that request only. It does not verify each instrument/endpoint entitlement or quota. The reviewed references do not state account limits. |
| Company fundamentals | Confirmed as separate data | The response includes financial-statement dates and metrics such as diluted EPS; those are not quote observations and are not integrated into market-data or trading paths. |

The official reference lists `/historical_data` periods and filters, but its parameter documentation uses `stock_name` while an example uses `symbol`; both the parameter and candle response shape require provider confirmation. The confirmed quote paths are the separate `currentPrice.NSE` and `.BSE` keys. No production-readiness claim is made.

For final project-wide testing, confirm any provider timestamp semantics, main-company listing identifiers, field paths, volume units, and account-plan coverage using provider-confirmed documentation or a safely redacted response. Do not configure the timestamp attestation until those semantics are established.

Official references reviewed: [Indian Stock Exchange API documentation](https://indianapi.in/documentation/indian-stock-market) and [Indian Stock Market API overview](https://indianapi.in/indian-stock-market).

Testing, builds, typechecks, lint, integration checks, and live API calls are intentionally deferred until final Signalist project-wide testing.
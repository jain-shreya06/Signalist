export type Portfolio = {
  availableCashPaise: number;
  reservedCashPaise: number;
  lastResetAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PortfolioPosition = Readonly<{
  exchange: "NSE" | "BSE";
  symbol: string;
  quantity: number;
  reservedQuantity: number;
  costBasisPaise: number;
}>;

export type PortfolioLoadResult =
  | { status: "loading" }
  | { status: "loaded"; portfolio: Portfolio }
  | { status: "unauthenticated" }
  | { status: "unavailable" }
  | { status: "network-error" }
  | { status: "invalid-response" }
  | { status: "session-error" };

export type PortfolioPositionsLoadResult =
  | { status: "loaded"; positions: readonly PortfolioPosition[] }
  | Exclude<PortfolioLoadResult, { status: "loaded"; portfolio: Portfolio } | { status: "loading" }>;

export const INITIAL_PORTFOLIO_LOAD_STATE: PortfolioLoadResult = { status: "loading" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ISO_UTC_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isDateString(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function parsePortfolio(value: unknown): Portfolio | null {
  if (!isRecord(value)) return null;
  const { availableCashPaise, reservedCashPaise, lastResetAt, createdAt, updatedAt } = value;
  if (
    typeof availableCashPaise !== "number" ||
    !Number.isSafeInteger(availableCashPaise) || availableCashPaise < 0 ||
    typeof reservedCashPaise !== "number" ||
    !Number.isSafeInteger(reservedCashPaise) || reservedCashPaise < 0 ||
    !Number.isSafeInteger(availableCashPaise + reservedCashPaise) ||
    !(lastResetAt === null || isDateString(lastResetAt)) ||
    !isDateString(createdAt) ||
    !isDateString(updatedAt)
  ) return null;

  return { availableCashPaise, reservedCashPaise, lastResetAt, createdAt, updatedAt };
}

export function parsePortfolioPositions(value: unknown): readonly PortfolioPosition[] | null {
  if (!isRecord(value) || !Array.isArray(value.positions)) return null;
  const positions: PortfolioPosition[] = [];
  for (const item of value.positions) {
    if (!isRecord(item)) return null;
    const { exchange, symbol, quantity, reservedQuantity, costBasisPaise } = item;
    if (
      (exchange !== "NSE" && exchange !== "BSE") ||
      typeof symbol !== "string" || !/^[A-Z0-9][A-Z0-9.&-]{0,29}$/.test(symbol) ||
      typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0 ||
      typeof reservedQuantity !== "number" || !Number.isSafeInteger(reservedQuantity) || reservedQuantity < 0 ||
      reservedQuantity > quantity ||
      typeof costBasisPaise !== "number" || !Number.isSafeInteger(costBasisPaise) || costBasisPaise < 0
    ) return null;
    positions.push({
      exchange,
      symbol,
      quantity,
      reservedQuantity,
      costBasisPaise,
    });
  }
  return positions;
}

export async function fetchPortfolio(
  fetcher: typeof fetch = fetch,
): Promise<PortfolioLoadResult> {
  let response: Response;
  try {
    response = await fetcher("/api/portfolio", {
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch {
    return { status: "network-error" };
  }

  if (response.status === 401) return { status: "unauthenticated" };
  if (response.status === 503) return { status: "unavailable" };
  if (!response.ok) return { status: "invalid-response" };

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { status: "invalid-response" };
  }

  const portfolio = parsePortfolio(payload);
  return portfolio ? { status: "loaded", portfolio } : { status: "invalid-response" };
}

export async function fetchPortfolioPositions(
  fetcher: typeof fetch = fetch,
): Promise<PortfolioPositionsLoadResult> {
  let response: Response;
  try {
    response = await fetcher("/api/portfolio/positions", {
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch {
    return { status: "network-error" };
  }

  if (response.status === 401) return { status: "unauthenticated" };
  if (response.status === 503) return { status: "unavailable" };
  if (!response.ok) return { status: "invalid-response" };

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { status: "invalid-response" };
  }

  const positions = parsePortfolioPositions(payload);
  return positions ? { status: "loaded", positions } : { status: "invalid-response" };
}

export function createPortfolioLoader(fetcher: typeof fetch = fetch) {
  const inFlightRequests = new Map<string, Promise<PortfolioLoadResult>>();

  return {
    load(sessionKey: string): Promise<PortfolioLoadResult> {
      const inFlight = inFlightRequests.get(sessionKey);
      if (inFlight) return inFlight;

      const request = fetchPortfolio(fetcher).finally(() => {
        if (inFlightRequests.get(sessionKey) === request) inFlightRequests.delete(sessionKey);
      });
      inFlightRequests.set(sessionKey, request);
      return request;
    },
  };
}

export function formatInrFromPaise(paise: number): string {
  if (!Number.isSafeInteger(paise) || paise < 0) {
    throw new RangeError("Paise amount must be a non-negative safe integer.");
  }

  const integerPaise = BigInt(paise);
  const rupees = integerPaise / 100n;
  const paiseFraction = (integerPaise % 100n).toString().padStart(2, "0");
  const formattedRupees = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(rupees);
  return `${formattedRupees}.${paiseFraction}`;
}

export function calculateTotalCashPaise(portfolio: Pick<Portfolio, "availableCashPaise" | "reservedCashPaise">): number {
  if (
    !Number.isSafeInteger(portfolio.availableCashPaise) || portfolio.availableCashPaise < 0 ||
    !Number.isSafeInteger(portfolio.reservedCashPaise) || portfolio.reservedCashPaise < 0
  ) throw new RangeError("Cash amounts must be non-negative safe integers.");
  const total = portfolio.availableCashPaise + portfolio.reservedCashPaise;
  if (!Number.isSafeInteger(total)) throw new RangeError("Total cash exceeds the safe integer range.");
  return total;
}

export function formatPortfolioDate(value: string | null): string {
  if (value === null) return "Never reset";
  if (!isDateString(value)) return "Unavailable";
  const date = new Date(value);
  return new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(date);
}

export const portfolioLoader = createPortfolioLoader();

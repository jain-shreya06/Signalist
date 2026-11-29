import { useEffect, useState } from "react";
import { useAuth } from "@/auth/session-context";
import {
  calculateTotalCashPaise,
  formatInrFromPaise,
  formatPortfolioDate,
  INITIAL_PORTFOLIO_LOAD_STATE,
  portfolioLoader,
  fetchPortfolioPositions,
  type PortfolioPosition,
  type PortfolioLoadResult,
} from "./portfolio-api";

type SessionPortfolioState = { sessionId: string; result: PortfolioLoadResult } | null;

export function PortfolioSummary({ sessionId }: { sessionId: string }) {
  const { refreshSession } = useAuth();
  const [loadedState, setLoadedState] = useState<SessionPortfolioState>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let active = true;
    setLoadedState({ sessionId, result: INITIAL_PORTFOLIO_LOAD_STATE });

    void portfolioLoader.load(sessionId).then(async (result) => {
      if (result.status === "unauthenticated") {
        const session = await refreshSession();
        if (!active) return;
        if (session.status === "authenticated") {
          setLoadedState({ sessionId, result: { status: "session-error" } });
        }
        return;
      }
      if (active) setLoadedState({ sessionId, result });
    });

    return () => { active = false; };
  }, [refreshSession, retryCount, sessionId]);

  const result = loadedState?.sessionId === sessionId
    ? loadedState.result
    : INITIAL_PORTFOLIO_LOAD_STATE;

  return <section className="portfolio-summary" aria-labelledby="portfolio-title" aria-live="polite">
    <div className="portfolio-heading">
      <div><p className="eyebrow">Virtual portfolio</p><h2 id="portfolio-title">Cash balance</h2></div>
    </div>

    {result.status === "loading" && <p className="portfolio-message" role="status">Loading your portfolio...</p>}
    {result.status === "unavailable" && <PortfolioError message="The portfolio service is temporarily unavailable." onRetry={() => setRetryCount((count) => count + 1)} />}
    {result.status === "network-error" && <PortfolioError message="Couldn't connect to your portfolio. Check your connection and try again." onRetry={() => setRetryCount((count) => count + 1)} />}
    {result.status === "invalid-response" && <PortfolioError message="We couldn't load your portfolio details." onRetry={() => setRetryCount((count) => count + 1)} />}
    {result.status === "session-error" && <PortfolioError message="We couldn't verify access to your portfolio." onRetry={() => setRetryCount((count) => count + 1)} />}
    {result.status === "loaded" && <>
      <div className="portfolio-cash-grid">
        <div className="portfolio-cash-card portfolio-cash-primary"><p>Available cash</p><strong>{formatInrFromPaise(result.portfolio.availableCashPaise)}</strong></div>
        <div className="portfolio-cash-card"><p>Reserved cash</p><strong>{formatInrFromPaise(result.portfolio.reservedCashPaise)}</strong></div>
        <div className="portfolio-cash-card"><p>Total cash</p><strong>{formatInrFromPaise(calculateTotalCashPaise(result.portfolio))}</strong></div>
      </div>
      <dl className="portfolio-dates">
        <div><dt>Portfolio created</dt><dd>{formatPortfolioDate(result.portfolio.createdAt)}</dd></div>
        <div><dt>Last reset</dt><dd>{formatPortfolioDate(result.portfolio.lastResetAt)}</dd></div>
      </dl>
    </>}
    <PortfolioHoldings sessionId={sessionId} />
  </section>;
}

type HoldingsState =
  | { status: "loading" }
  | { status: "loaded"; positions: readonly PortfolioPosition[] }
  | { status: "unavailable" };

function PortfolioHoldings({ sessionId }: { sessionId: string }) {
  const [state, setState] = useState<HoldingsState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    void fetchPortfolioPositions().then((result) => {
      if (!active) return;
      setState(result.status === "loaded"
        ? { status: "loaded", positions: result.positions }
        : { status: "unavailable" });
    });
    return () => { active = false; };
  }, [sessionId]);

  return <section className="portfolio-holdings" aria-labelledby="portfolio-holdings-title">
    <div className="portfolio-heading">
      <div><p className="eyebrow">User-scoped positions</p><h3 id="portfolio-holdings-title">Holdings</h3></div>
      <p>Total portfolio value: unavailable until every holding has a trusted market value.</p>
    </div>
    {state.status === "loading" && <p className="portfolio-message" role="status">Loading holdings...</p>}
    {state.status === "unavailable" && <p className="portfolio-message" role="alert">Holdings are temporarily unavailable.</p>}
    {state.status === "loaded" && state.positions.length === 0 && <p className="portfolio-message" role="status">No shares are currently held.</p>}
    {state.status === "loaded" && state.positions.length > 0 && <div className="portfolio-holdings-scroll">
      <table className="portfolio-holdings-table">
        <thead><tr><th scope="col">Instrument</th><th scope="col">Shares</th><th scope="col">Reserved</th><th scope="col">Available</th><th scope="col">Aggregate cost basis</th><th scope="col">Market value</th></tr></thead>
        <tbody>{state.positions.map((position) => <tr key={`${position.exchange}:${position.symbol}`}>
          <th scope="row">{position.exchange} · {position.symbol}</th>
          <td>{position.quantity}</td>
          <td>{position.reservedQuantity}</td>
          <td>{position.quantity - position.reservedQuantity}</td>
          <td>{formatInrFromPaise(position.costBasisPaise)}</td>
          <td>Unavailable — trusted quote not loaded</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

function PortfolioError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="portfolio-error" role="alert">
    <p>{message}</p>
    <button className="button button-secondary" type="button" onClick={onRetry}>Try again</button>
  </div>;
}

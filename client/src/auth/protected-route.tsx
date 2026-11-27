import { Navigate, Outlet, useLocation } from "react-router-dom";
import { getSessionStatus } from "./auth-state";
import { useAuth } from "./session-context";

export function ProtectedRoute() {
  const { state, refreshSession } = useAuth();
  const location = useLocation();
  const status = getSessionStatus({
    pending: state.status === "loading",
    hasSession: state.status === "authenticated",
    hasError: state.status === "error",
  });

  if (status === "loading") {
    return <main className="auth-loading" aria-live="polite">Checking your session...</main>;
  }
  if (status === "error") {
    return (
      <main className="auth-loading" role="alert">
        <p>We couldn't check your session. Check your connection and try again.</p>
        <button className="button button-secondary" onClick={() => void refreshSession()}>Try again</button>
      </main>
    );
  }
  if (status === "unauthenticated") {
    return <Navigate to="/sign-in" replace state={{ from: location }} />;
  }
  return <Outlet />;
}

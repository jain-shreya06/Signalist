import { useState } from "react";
import type { FormEvent } from "react";
import { Link, Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";
import { authClient } from "./client";
import { getReturnPath, getSignInErrorMessage, getSignUpErrorMessage, validateSignUpFields } from "./auth-state";
import { PortfolioSummary } from "@/portfolio/portfolio-summary";
import { MarketDataPanel } from "@/market-data/market-data-panel";
import { useAuth } from "./session-context";
import { NotificationNavigationLink } from "@/notifications/notifications-page";
import { useRealtime } from "@/realtime/realtime-provider";

function AuthShell({ title, subtitle, children, footer }: { title: string; subtitle: string; children: React.ReactNode; footer: React.ReactNode }) {
  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-title">
        <Link to="/" className="brand-mark" aria-label="Signalist home"><span className="brand-icon">S</span><span>Signalist</span></Link>
        <div className="auth-heading"><p className="eyebrow">Your market workspace</p><h1 id="auth-title">{title}</h1><p>{subtitle}</p></div>
        {children}
        <div className="auth-footer">{footer}</div>
      </section>
    </main>
  );
}

export function SignUpPage() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { state, refreshSession } = useAuth();
  const navigate = useNavigate();

  if (state.status === "authenticated") return <Navigate to="/app" replace />;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(""); setSuccess("");
    const cleanName = name.trim();
    const cleanEmail = email.trim();
    const validationError = validateSignUpFields({ name, email, password, confirmPassword });
    if (validationError) { setError(validationError); return; }

    setIsSubmitting(true);
    try {
      const { error: signUpError } = await authClient.signUp.email({ name: cleanName, email: cleanEmail, password });
      if (signUpError) { setError(getSignUpErrorMessage(signUpError.code)); return; }
      setSuccess("Your account is ready. Signing you in...");
      const session = await refreshSession();
      if (session.status === "authenticated") navigate("/app", { replace: true });
      else { setSuccess(""); setError("Your account was created, but we couldn't start a session. Please sign in."); }
    } catch {
      setError("We couldn't create your account. Check your details and try again.");
    } finally { setIsSubmitting(false); }
  }

  return <AuthShell title="Create your account" subtitle="Start building your market workspace." footer={<>Already have an account? <Link to="/sign-in">Sign in</Link></>}>
    <form className="auth-form" onSubmit={handleSubmit} noValidate>
      <label htmlFor="signup-name">Full name</label>
      <input id="signup-name" name="name" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} required disabled={isSubmitting} />
      <label htmlFor="signup-email">Email</label>
      <input id="signup-email" name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required disabled={isSubmitting} />
      <label htmlFor="signup-password">Password</label>
      <input id="signup-password" name="password" type="password" autoComplete="new-password" minLength={8} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} required disabled={isSubmitting} />
      <label htmlFor="signup-confirm-password">Confirm password</label>
      <input id="signup-confirm-password" name="confirmPassword" type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} required disabled={isSubmitting} />
      {error && <p className="form-message form-error" role="alert">{error}</p>}
      {success && <p className="form-message form-success" role="status">{success}</p>}
      <button className="button button-primary" type="submit" disabled={isSubmitting}>{isSubmitting ? "Creating account..." : "Create account"}</button>
    </form>
  </AuthShell>;
}

export function SignInPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { state, refreshSession } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const from = (location.state as { from?: unknown } | null)?.from;
  const returnPath = getReturnPath(from);

  if (state.status === "authenticated") return <Navigate to={returnPath} replace />;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError("");
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) { setError("Enter your email and password."); return; }
    setIsSubmitting(true);
    try {
      const { error: signInError } = await authClient.signIn.email({ email: cleanEmail, password });
      if (signInError) { setError(getSignInErrorMessage()); return; }
      const session = await refreshSession();
      if (session.status === "authenticated") navigate(returnPath, { replace: true });
      else setError("We couldn't start your session. Please try again.");
    } catch {
      setError(getSignInErrorMessage());
    } finally { setIsSubmitting(false); }
  }

  return <AuthShell title="Welcome back" subtitle="Sign in to continue to your workspace." footer={<>New to Signalist? <Link to="/sign-up">Create an account</Link></>}>
    <form className="auth-form" onSubmit={handleSubmit} noValidate>
      <label htmlFor="signin-email">Email</label>
      <input id="signin-email" name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required disabled={isSubmitting} />
      <label htmlFor="signin-password">Password</label>
      <input id="signin-password" name="password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required disabled={isSubmitting} />
      {error && <p className="form-message form-error" role="alert">{error}</p>}
      <button className="button button-primary" type="submit" disabled={isSubmitting}>{isSubmitting ? "Signing in..." : "Sign in"}</button>
    </form>
  </AuthShell>;
}

export function ApplicationLayout() {
  const { state, signOut } = useAuth();
  const { status: realtimeStatus } = useRealtime();
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [isSigningOut, setIsSigningOut] = useState(false);
  if (state.status !== "authenticated") return null;

  async function handleSignOut() {
    setError(""); setIsSigningOut(true);
    try { await signOut(); navigate("/sign-in", { replace: true }); }
    catch { setError("We couldn't sign you out. Please try again."); }
    finally { setIsSigningOut(false); }
  }

  const realtimeLabel = realtimeStatus === "connected" ? "Connected" :
    realtimeStatus === "connecting" ? "Connecting" :
      realtimeStatus === "reconnecting" ? "Reconnecting" :
        realtimeStatus === "authentication_rejected" ? "Session rejected" :
          realtimeStatus === "unavailable" ? "Unavailable" : "Disconnected";

  return <main className="workspace-page">
    <header className="workspace-header"><Link to="/app" className="brand-mark"><span className="brand-icon">S</span><span>Signalist</span></Link><nav className="workspace-actions" aria-label="Account navigation"><Link to="/app/orders">Orders</Link><Link to="/app/history">History</Link><Link to="/app/price-alerts">Price Alerts</Link><NotificationNavigationLink /><Link to="/app/watchlists">Watchlists</Link><Link to="/app/account">Account</Link><span role="status" aria-live="polite">Updates: {realtimeLabel}</span><button className="button button-secondary" onClick={() => void handleSignOut()} disabled={isSigningOut}>{isSigningOut ? "Signing out..." : "Sign out"}</button></nav></header>
    {error && <p className="form-message form-error" role="alert">{error}</p>}
    <Outlet />
  </main>;
}

export function ApplicationHome() {
  const { state } = useAuth();
  if (state.status !== "authenticated") return null;
  return <>
    <section className="welcome-panel"><p className="eyebrow">Signed in</p><h1>Welcome, {state.user.name}.</h1><p>Your account is connected. Your market workspace is ready for the next phase.</p><p><Link to="/app/account">View your account</Link></p></section>
    <p className="watchlists-home-link"><Link to="/app/watchlists">Manage your watchlists</Link></p>
    <PortfolioSummary sessionId={state.session.id} />
    <MarketDataPanel />
  </>;
}

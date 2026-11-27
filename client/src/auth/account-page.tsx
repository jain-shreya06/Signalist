import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { MAX_DISPLAY_NAME_LENGTH, validateDisplayName } from "./auth-state";
import { authClient } from "./client";
import { EMPTY_PASSWORD_CHANGE_FIELDS, getPasswordChangeSuccessState, submitPasswordChange, type PasswordChangeFields } from "./password-change";
import { useAuth } from "./session-context";

function formatAccountDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(date);
}

export function AccountPage() {
  const { state, refreshSession } = useAuth();
  const user = state.status === "authenticated" ? state.user : null;
  const [name, setName] = useState(user?.name ?? "");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [isUpdating, setIsUpdating] = useState(false);
  const [copyMessage, setCopyMessage] = useState("");
  const [passwordFields, setPasswordFields] = useState<PasswordChangeFields>(EMPTY_PASSWORD_CHANGE_FIELDS);
  const [visiblePasswords, setVisiblePasswords] = useState({ current: false, next: false, confirm: false });
  const [passwordError, setPasswordError] = useState("");
  const [passwordSuccess, setPasswordSuccess] = useState("");
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const passwordChangeInFlight = useRef(false);
  const navigate = useNavigate();

  useEffect(() => {
    if (user) setName(user.name);
  }, [user?.name]);

  if (!user) return null;
  const userId = user.id;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setSuccess("");
    const validation = validateDisplayName(name);
    if ("error" in validation) {
      setError(validation.error);
      return;
    }

    setIsUpdating(true);
    try {
      const result = await authClient.updateUser({ name: validation.value });
      if (result.error) {
        setError(result.error.message || "We couldn't update your name. Please try again.");
        return;
      }
      const refreshed = await refreshSession();
      if (refreshed.status !== "authenticated") {
        setError("Your name was updated, but we couldn't refresh your account details.");
        return;
      }
      setName(refreshed.user.name);
      setSuccess("Your name has been updated.");
    } catch {
      setError("We couldn't update your name. Please try again.");
    } finally {
      setIsUpdating(false);
    }
  }

  async function copyUserId() {
    try {
      await navigator.clipboard.writeText(userId);
      setCopyMessage("User ID copied.");
    } catch {
      setCopyMessage("Copy isn't available in this browser.");
    }
  }

  function updatePasswordField(field: keyof PasswordChangeFields, value: string) {
    setPasswordFields((current) => ({ ...current, [field]: value }));
    setPasswordError("");
    setPasswordSuccess("");
  }

  function togglePasswordVisibility(field: keyof typeof visiblePasswords) {
    setVisiblePasswords((current) => ({ ...current, [field]: !current[field] }));
  }

  async function handlePasswordChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passwordChangeInFlight.current) return;
    setPasswordError("");
    setPasswordSuccess("");
    passwordChangeInFlight.current = true;
    setIsChangingPassword(true);
    try {
      const result = await submitPasswordChange(passwordFields, async (request) => {
        const response = await authClient.changePassword(request);
        return { error: response.error ? { code: response.error.code } : null };
      });
      if (!result.success) {
        setPasswordError(result.message);
        return;
      }

      const successState = getPasswordChangeSuccessState();
      setPasswordFields(successState.fields);
      setPasswordSuccess(successState.message);
      const refreshed = await refreshSession();
      if (refreshed.status === "unauthenticated") {
        navigate("/sign-in", { replace: true });
      } else if (refreshed.status === "error") {
        setPasswordError("Your password changed, but we couldn't confirm your session. Try checking your connection, then retry.");
      }
    } catch {
      setPasswordError("We couldn't change your password. Please try again.");
    } finally {
      passwordChangeInFlight.current = false;
      setIsChangingPassword(false);
    }
  }

  return <section className="account-panel" aria-labelledby="account-title">
    <p className="eyebrow">Your account</p>
    <h1 id="account-title">Profile</h1>
    <p className="account-intro">Manage your display name and review your account details.</p>

    <form className="auth-form account-name-form" onSubmit={handleSubmit} noValidate>
      <label htmlFor="account-name">Name</label>
      <input id="account-name" name="name" autoComplete="name" value={name} maxLength={MAX_DISPLAY_NAME_LENGTH} onChange={(event) => setName(event.target.value)} disabled={isUpdating} aria-invalid={Boolean(error)} aria-describedby={error ? "account-name-error" : undefined} />
      {error && <p id="account-name-error" className="form-message form-error" role="alert">{error}</p>}
      {success && <p className="form-message form-success" role="status">{success}</p>}
      <button className="button button-primary" type="submit" disabled={isUpdating}>{isUpdating ? "Saving name..." : "Save name"}</button>
    </form>

    <dl className="account-details">
      <div><dt>Email</dt><dd>{user.email}</dd></div>
      <div><dt>Email verification</dt><dd><span className={user.emailVerified ? "status-pill status-verified" : "status-pill"}>{user.emailVerified ? "Verified" : "Not verified"}</span></dd></div>
      <div><dt>Account created</dt><dd>{formatAccountDate(user.createdAt)}</dd></div>
    </dl>

    <section className="security-section" aria-labelledby="security-title">
      <p className="eyebrow">Security</p>
      <h2 id="security-title">Password &amp; Security</h2>
      <p className="account-intro">Change your password and sign out other active sessions.</p>
      <form className="auth-form password-change-form" onSubmit={handlePasswordChange} noValidate>
        <label htmlFor="current-password">Current password</label>
        <div className="password-input-row">
          <input id="current-password" name="currentPassword" type={visiblePasswords.current ? "text" : "password"} autoComplete="current-password" value={passwordFields.currentPassword} onChange={(event) => updatePasswordField("currentPassword", event.target.value)} disabled={isChangingPassword} />
          <button className="button button-secondary password-visibility" type="button" aria-label={`${visiblePasswords.current ? "Hide" : "Show"} current password`} aria-pressed={visiblePasswords.current} onClick={() => togglePasswordVisibility("current")}>{visiblePasswords.current ? "Hide" : "Show"}</button>
        </div>
        <label htmlFor="new-password">New password</label>
        <div className="password-input-row">
          <input id="new-password" name="newPassword" type={visiblePasswords.next ? "text" : "password"} autoComplete="new-password" value={passwordFields.newPassword} maxLength={128} onChange={(event) => updatePasswordField("newPassword", event.target.value)} disabled={isChangingPassword} />
          <button className="button button-secondary password-visibility" type="button" aria-label={`${visiblePasswords.next ? "Hide" : "Show"} new password`} aria-pressed={visiblePasswords.next} onClick={() => togglePasswordVisibility("next")}>{visiblePasswords.next ? "Hide" : "Show"}</button>
        </div>
        <label htmlFor="confirm-new-password">Confirm new password</label>
        <div className="password-input-row">
          <input id="confirm-new-password" name="confirmPassword" type={visiblePasswords.confirm ? "text" : "password"} autoComplete="new-password" value={passwordFields.confirmPassword} maxLength={128} onChange={(event) => updatePasswordField("confirmPassword", event.target.value)} disabled={isChangingPassword} />
          <button className="button button-secondary password-visibility" type="button" aria-label={`${visiblePasswords.confirm ? "Hide" : "Show"} confirmation password`} aria-pressed={visiblePasswords.confirm} onClick={() => togglePasswordVisibility("confirm")}>{visiblePasswords.confirm ? "Hide" : "Show"}</button>
        </div>
        {passwordError && <p className="form-message form-error" role="alert">{passwordError}</p>}
        {passwordSuccess && <p className="form-message form-success" role="status">{passwordSuccess}</p>}
        <button className="button button-primary" type="submit" disabled={isChangingPassword}>{isChangingPassword ? "Changing password..." : "Change Password"}</button>
      </form>
    </section>

    <div className="account-id">
      <div><p className="account-id-label">User ID</p><code>{userId}</code></div>
      <button className="button button-secondary" type="button" onClick={() => void copyUserId()}>Copy ID</button>
      {copyMessage && <p className="form-message" role="status">{copyMessage}</p>}
    </div>
    <p className="account-back"><Link to="/app">Back to workspace</Link></p>
  </section>;
}

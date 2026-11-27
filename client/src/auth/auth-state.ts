export type SessionStatus = "loading" | "authenticated" | "unauthenticated" | "error";

export const MAX_DISPLAY_NAME_LENGTH = 255;

export function validateDisplayName(value: string): { value: string } | { error: string } {
  const name = value.trim();
  if (!name) return { error: "Enter a name to continue." };
  if (name.length > MAX_DISPLAY_NAME_LENGTH) return { error: `Use a name with ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.` };
  return { value: name };
}

export function getSessionStatus(input: {
  pending: boolean;
  hasSession: boolean;
  hasError: boolean;
}): SessionStatus {
  if (input.pending) return "loading";
  if (input.hasError) return "error";
  return input.hasSession ? "authenticated" : "unauthenticated";
}

export function validateSignUpFields(input: { name: string; email: string; password: string; confirmPassword: string }): string | null {
  if (!input.name.trim() || !input.email.trim() || !input.password || !input.confirmPassword) return "Complete every field to continue.";
  if (input.password.length < 8 || input.password.length > 128) return "Use a password between 8 and 128 characters.";
  if (input.password !== input.confirmPassword) return "Your passwords do not match.";
  return null;
}

export function getReturnPath(from: unknown): string {
  const candidate = typeof from === "string"
    ? from
    : from && typeof from === "object" && "pathname" in from && typeof from.pathname === "string"
      ? from.pathname + ("search" in from && typeof from.search === "string" ? from.search : "") + ("hash" in from && typeof from.hash === "string" ? from.hash : "")
      : "/app";
  return candidate.startsWith("/") && !candidate.startsWith("//") ? candidate : "/app";
}

export function getSignUpErrorMessage(code?: string): string {
  if (code === "USER_ALREADY_EXISTS" || code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" || code === "EMAIL_ALREADY_EXISTS") {
    return "An account with this email may already exist. Try signing in or use another email.";
  }
  return "We couldn't create your account. Check your details and try again.";
}

export function getSignInErrorMessage(): string {
  return "We couldn't sign you in with those details. Check your email and password and try again.";
}

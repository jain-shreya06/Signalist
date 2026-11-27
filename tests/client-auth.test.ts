import assert from "node:assert/strict";
import test from "node:test";
import { getReturnPath, getSessionStatus, getSignInErrorMessage, getSignUpErrorMessage, validateDisplayName, validateSignUpFields } from "../client/src/auth/auth-state.ts";

test("session status keeps protected UI pending until loading completes", () => {
  assert.equal(getSessionStatus({ pending: true, hasSession: false, hasError: false }), "loading");
  assert.equal(getSessionStatus({ pending: false, hasSession: true, hasError: false }), "authenticated");
  assert.equal(getSessionStatus({ pending: false, hasSession: false, hasError: false }), "unauthenticated");
  assert.equal(getSessionStatus({ pending: false, hasSession: false, hasError: true }), "error");
});

test("return path preserves internal path, query and hash while rejecting external URLs", () => {
  assert.equal(getReturnPath({ pathname: "/app/orders", search: "?page=2", hash: "#recent" }), "/app/orders?page=2#recent");
  assert.equal(getReturnPath("//example.com"), "/app");
  assert.equal(getReturnPath("https://example.com"), "/app");
});

test("sign-in errors do not reveal whether an account exists", () => {
  assert.equal(getSignInErrorMessage(), "We couldn't sign you in with those details. Check your email and password and try again.");
});

test("signup maps duplicate-email codes to actionable but cautious copy", () => {
  assert.match(getSignUpErrorMessage("USER_ALREADY_EXISTS"), /may already exist/);
  assert.match(getSignUpErrorMessage("UNEXPECTED"), /couldn't create your account/);
});

test("signup validation enforces required fields, password length and confirmation", () => {
  assert.match(validateSignUpFields({ name: "", email: "", password: "", confirmPassword: "" }) ?? "", /every field/);
  assert.match(validateSignUpFields({ name: "A", email: "a@example.com", password: "short", confirmPassword: "short" }) ?? "", /8 and 128/);
  assert.match(validateSignUpFields({ name: "A", email: "a@example.com", password: "password123", confirmPassword: "password321" }) ?? "", /do not match/);
  assert.equal(validateSignUpFields({ name: "A", email: "a@example.com", password: "password123", confirmPassword: "password123" }), null);
});

test("display-name validation trims whitespace and rejects blank or overlong values", () => {
  assert.deepEqual(validateDisplayName(""), { error: "Enter a name to continue." });
  assert.deepEqual(validateDisplayName("   \t "), { error: "Enter a name to continue." });
  assert.deepEqual(validateDisplayName("  Ada Lovelace  "), { value: "Ada Lovelace" });
  assert.match("error" in validateDisplayName("x".repeat(256)) ? validateDisplayName("x".repeat(256)).error : "", /255/);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_PASSWORD_CHANGE_FIELDS,
  getPasswordChangeErrorMessage,
  getPasswordChangeSuccessState,
  PASSWORD_CHANGE_SUCCESS_MESSAGE,
  submitPasswordChange,
  validatePasswordChangeFields,
} from "../client/src/auth/password-change.ts";

test("password change validation rejects each missing field", () => {
  assert.match(validatePasswordChangeFields(EMPTY_PASSWORD_CHANGE_FIELDS) ?? "", /Enter your current password/);
  assert.ok(validatePasswordChangeFields({ currentPassword: "current", newPassword: "", confirmPassword: "" }));
  assert.ok(validatePasswordChangeFields({ currentPassword: "", newPassword: "new-password", confirmPassword: "new-password" }));
  assert.ok(validatePasswordChangeFields({ currentPassword: "current", newPassword: "new-password", confirmPassword: "" }));
});

test("password change validation enforces new password length without normalization", () => {
  assert.match(validatePasswordChangeFields({ currentPassword: "current", newPassword: "short7!", confirmPassword: "short7!" }) ?? "", /at least 8/);
  assert.match(validatePasswordChangeFields({ currentPassword: "current", newPassword: "x".repeat(129), confirmPassword: "x".repeat(129) }) ?? "", /128 characters/);
  assert.equal(validatePasswordChangeFields({ currentPassword: " current ", newPassword: "12345678", confirmPassword: "12345678" }), null);
  assert.equal(validatePasswordChangeFields({ currentPassword: "current", newPassword: "x".repeat(128), confirmPassword: "x".repeat(128) }), null);
  assert.match(validatePasswordChangeFields({ currentPassword: "current", newPassword: "12345678", confirmPassword: " 12345678 " }) ?? "", /do not match/);
});

test("password change request contains only the expected fields and revokes other sessions", async () => {
  let request: unknown;
  const result = await submitPasswordChange(
    { currentPassword: "old-secret", newPassword: "new-secret-123", confirmPassword: "new-secret-123" },
    async (value) => {
      request = value;
      return { error: null };
    },
  );
  assert.deepEqual(result, { success: true });
  assert.deepEqual(request, {
    currentPassword: "old-secret",
    newPassword: "new-secret-123",
    revokeOtherSessions: true,
  });
});

test("password fields clear after successful change", () => {
  assert.deepEqual(getPasswordChangeSuccessState(), {
    fields: { currentPassword: "", newPassword: "", confirmPassword: "" },
    message: PASSWORD_CHANGE_SUCCESS_MESSAGE,
  });
});

test("incorrect current password gets a clear safe message", async () => {
  assert.equal(getPasswordChangeErrorMessage("INVALID_PASSWORD"), "Your current password is incorrect.");
  assert.equal(getPasswordChangeErrorMessage("INTERNAL_ERROR"), "We couldn't change your password. Check your details and try again.");
  const result = await submitPasswordChange(
    { currentPassword: "wrong", newPassword: "new-secret-123", confirmPassword: "new-secret-123" },
    async () => ({ error: { code: "INVALID_PASSWORD" } }),
  );
  assert.deepEqual(result, { success: false, message: "Your current password is incorrect." });
});

test("invalid password input never calls the password API", async () => {
  let wasCalled = false;
  const result = await submitPasswordChange(EMPTY_PASSWORD_CHANGE_FIELDS, async () => {
    wasCalled = true;
    return { error: null };
  });
  assert.equal(wasCalled, false);
  assert.equal(result.success, false);
});

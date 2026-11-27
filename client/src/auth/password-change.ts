export type PasswordChangeFields = {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
};

export type PasswordChangeRequest = {
  currentPassword: string;
  newPassword: string;
  revokeOtherSessions: true;
};

export const EMPTY_PASSWORD_CHANGE_FIELDS: PasswordChangeFields = {
  currentPassword: "",
  newPassword: "",
  confirmPassword: "",
};

export const PASSWORD_CHANGE_SUCCESS_MESSAGE = "Password changed. Other active sessions have been signed out.";

export function validatePasswordChangeFields(fields: PasswordChangeFields): string | null {
  if (!fields.currentPassword || !fields.newPassword || !fields.confirmPassword) {
    return "Enter your current password, new password, and confirmation.";
  }
  if (fields.newPassword.length < 8) return "Your new password must be at least 8 characters.";
  if (fields.newPassword.length > 128) return "Your new password must be 128 characters or fewer.";
  if (fields.confirmPassword !== fields.newPassword) return "Your new passwords do not match.";
  return null;
}

export function getPasswordChangeErrorMessage(code?: string): string {
  if (code === "INVALID_PASSWORD") return "Your current password is incorrect.";
  return "We couldn't change your password. Check your details and try again.";
}

export function getPasswordChangeSuccessState() {
  return { fields: EMPTY_PASSWORD_CHANGE_FIELDS, message: PASSWORD_CHANGE_SUCCESS_MESSAGE };
}

export async function submitPasswordChange(
  fields: PasswordChangeFields,
  changePassword: (request: PasswordChangeRequest) => Promise<{ error?: { code?: string } | null }>,
): Promise<{ success: true } | { success: false; message: string }> {
  const validationError = validatePasswordChangeFields(fields);
  if (validationError) return { success: false, message: validationError };

  const result = await changePassword({
    currentPassword: fields.currentPassword,
    newPassword: fields.newPassword,
    revokeOtherSessions: true,
  });
  if (result.error) return { success: false, message: getPasswordChangeErrorMessage(result.error.code) };
  return { success: true };
}

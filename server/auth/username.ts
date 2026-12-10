export const USERNAME_MIN_LEN = 3;
export const USERNAME_MAX_LEN = 24;
export const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{2,23}$/;

export type UsernameValidation =
  | { ok: true; username: string }
  | { ok: false; error: string };

export function normalizeAndValidateUsername(raw: unknown): UsernameValidation {
  const username = String(raw ?? '').trim();
  if (!username) {
    return { ok: false, error: 'Username is required' };
  }
  if (username.length < USERNAME_MIN_LEN || username.length > USERNAME_MAX_LEN) {
    return {
      ok: false,
      error: `Username must be ${USERNAME_MIN_LEN}-${USERNAME_MAX_LEN} characters`,
    };
  }
  if (!USERNAME_PATTERN.test(username)) {
    return {
      ok: false,
      error: 'Username must start with a letter and use only letters, numbers, and underscores',
    };
  }
  return { ok: true, username };
}

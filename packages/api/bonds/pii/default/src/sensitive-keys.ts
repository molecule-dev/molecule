/**
 * Sensitive property names: `redactObject()` replaces such a property's
 * whole value, whatever it contains, because a password or session cookie
 * has no pattern to detect.
 *
 * @module
 */

/**
 * Property names that are always treated as sensitive. A property matches
 * when its name, lowercased with everything but letters and digits removed,
 * ENDS WITH one of these names normalized the same way — so `password`
 * covers `newPassword` and `db_password`, `token` covers `accessToken` and
 * `refresh_token`, `apiKey` covers `x-api-key` and `stripeApiKey`, while
 * `maxTokens` and `tokenizer` stay untouched.
 */
export const DEFAULT_SENSITIVE_KEYS: readonly string[] = [
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'passwordHash',
  'passwordConfirmation',
  'secret',
  'token',
  'apiKey',
  'secretKey',
  'secretAccessKey',
  'privateKey',
  'authorization',
  'cookie',
  'credential',
  'credentials',
  'sessionId',
  'connectionString',
  'ssn',
  'socialSecurityNumber',
  'creditCard',
  'cardNumber',
  'cvv',
  'cvc',
  'securityCode',
  'mnemonic',
  'seedPhrase',
]

/**
 * Normalizes a property name for sensitive-key matching: lowercase, letters
 * and digits only (`X-Api-Key` → `xapikey`).
 *
 * @param key - The property name.
 * @returns The normalized name.
 */
export const normalizeKeyName = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Whether a property name is sensitive.
 *
 * @param key - The property name.
 * @param sensitive - Normalized sensitive names (see {@link normalizeKeyName}).
 * @returns `true` when the normalized name ends with a sensitive name.
 */
export const isSensitiveKey = (key: string, sensitive: readonly string[]): boolean => {
  const normalized = normalizeKeyName(key)
  return normalized !== '' && sensitive.some((name) => normalized.endsWith(name))
}

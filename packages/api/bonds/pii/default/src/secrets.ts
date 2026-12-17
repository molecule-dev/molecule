/**
 * PII default bond configuration — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) lists it in boot-time
 * configuration reports and in the "not configured" error `hash` mode throws.
 * Nothing here is needed for `placeholder`, `mask` or `remove` redaction.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** The environment variable holding the default `hash`-mode salt. */
export const PII_HASH_SALT_KEY = 'PII_HASH_SALT'

/** The shortest salt `hash` mode accepts. */
export const MIN_HASH_SALT_LENGTH = 16

/** Environment settings read by the PII default bond. */
export const piiDefaultSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PII_HASH_SALT',
    description:
      "PII hash salt — Optional; only redaction with mode: 'hash' needs it (or a per-call hashSalt option). A random secret of 16+ characters that keys the HMAC-SHA256 of each detected value, so equal values hash alike but nobody can reverse a hash by hashing guesses (phone numbers and SSNs are few enough to try them all). Generate it with `openssl rand -hex 32`, keep it stable (changing it changes every hash), and never log it.",
    required: false,
    pattern: '^.{16,}$',
    example: '<output of: openssl rand -hex 32>',
  },
]

registerSecrets(piiDefaultSecretDefinitions)

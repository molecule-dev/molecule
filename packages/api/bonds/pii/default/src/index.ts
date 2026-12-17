/**
 * Zero-dependency PII detection and redaction provider for molecule.dev.
 *
 * @example
 * ```typescript
 * import { redactPii, redactPiiObject, setProvider } from '@molecule/api-pii'
 * import { provider } from '@molecule/api-pii-default'
 *
 * // Bond once at startup.
 * setProvider(provider)
 *
 * // Before a prompt leaves your server:
 * const prompt = redactPii('Customer jane@example.com paid with 4111 1111 1111 1111').text
 * // 'Customer [EMAIL] paid with [CREDIT_CARD]'
 *
 * // Your own identifiers, as type 'custom':
 * redactPii('Ticket for EMP-004211', {
 *   customPatterns: [{ label: 'employee_id', pattern: /\bEMP-\d{6}\b/ }],
 * }).text
 * // 'Ticket for [EMPLOYEE_ID]'
 *
 * // Joinable pseudonyms (set PII_HASH_SALT, 16+ random characters, or pass hashSalt):
 * redactPii('jane@example.com', { mode: 'hash' }).text
 * // '[EMAIL:…16 hex…]' — the same for 'JANE@example.com'
 *
 * // A redacted copy of a record (the input is untouched):
 * const safe = redactPiiObject(
 *   { user: { email: 'jane@example.com', phone: '2125550100', password: 'hunter2' } },
 *   { sensitiveKeys: ['dateOfBirth'] },
 * )
 * // { user: { email: '[EMAIL]', phone: '[PHONE]', password: '[REDACTED]' } }
 * ```
 * @remarks
 * - **Pure TypeScript, no network.** Detection runs in-process with
 *   `node:crypto` (HMAC-SHA256, `hash` mode only) as the sole import; text is
 *   never sent anywhere.
 * - **What it finds, and how it avoids false positives:**
 *   - `email` — ASCII addresses with a real TLD (`logo@2x.png` is not one).
 *   - `credit_card` — 13–19 digits (spaces or hyphens, used consistently)
 *     that start 2–6, pass the Luhn check and are not one repeated digit.
 *     `label` is the brand (`visa`, `mastercard`, `amex`, …) when known.
 *   - `iban` — a registry country code, that country's exact length, and the
 *     ISO 13616 mod-97 checksum; `label` is the country code.
 *   - `ssn` — `AAA-GG-SSSS` / `AAA GG SSSS` with issuable parts (area not
 *     `000`, `666` or `9xx`; group not `00`; serial not `0000`). A bare
 *     9-digit run counts only right after "SSN" / "social security".
 *   - `phone` — `+` / `00` international numbers (8–15 digits), North
 *     American numbers written with separators or `(212)`, and bare or
 *     national-format numbers only right after a keyword such as "phone",
 *     "tel", "mobile", "call" or "fax". Dates, versions and order numbers
 *     are not phones.
 *   - `ip_address` — IPv4 (no leading zeros; a user-agent version such as
 *     `Chrome/120.0.0.0` is skipped) and IPv6 (full, `::`-compressed or
 *     IPv4-suffixed; `::1`-style loopback and bare link-local skipped).
 *   - `jwt` — `eyJ….eyJ….signature`.
 *   - `api_key` — issuer-prefixed keys (OpenAI/Anthropic `sk-`, Stripe
 *     `sk_live_`/`pk_live_`/`whsec_`, GitHub `ghp_`/`github_pat_`, GitLab
 *     `glpat-`, AWS `AKIA`/`ASIA`, Google `AIza`, Slack `xox?-`, SendGrid,
 *     npm, Hugging Face, Groq, xAI, Shopify, Twilio, DigitalOcean), `Bearer`
 *     tokens, `Authorization: Basic` credentials, and PEM / OpenSSH / PGP
 *     private key blocks (even truncated ones). `label` names the issuer.
 * - **Not detected:** names, street addresses, dates of birth, passport or
 *   national ID numbers. Use `customPatterns` for your own formats and
 *   `sensitiveKeys` for fields that are sensitive whatever they hold.
 * - **Overlaps never corrupt the output.** When detectors claim overlapping
 *   text, a span containing the others wins; partly overlapping spans merge
 *   into one (typed by priority: custom › jwt › api_key › iban › credit_card
 *   › email › ssn › ip_address › phone), so no flagged character survives
 *   and replacements never collide.
 * - **Modes:** `placeholder` (default) gives `[EMAIL]`, `[CREDIT_CARD]`, and
 *   a custom label in upper snake case (`employee_id` → `[EMPLOYEE_ID]`).
 *   `mask` hides letters/digits with `*` and keeps punctuation;
 *   `preserveLast` never reveals more than half of a match. `hash` gives
 *   `[TAG:<16 hex>]`, the HMAC-SHA256 of the canonical value (lowercased
 *   email, digits-only card/phone/SSN, spaceless IBAN), so spellings of one
 *   value hash alike. `remove` deletes matches.
 * - **`hash` mode needs a salt of 16+ characters:** `options.hashSalt`, else
 *   the `PII_HASH_SALT` environment variable. Without one, every `hash` call
 *   throws a 503 `config.notConfigured` error naming `PII_HASH_SALT` —
 *   whether or not the text holds PII — and a shorter salt throws a
 *   `RangeError`: an unsalted hash of a phone number or SSN is reversible by
 *   hashing every candidate.
 * - **Options are validated on every call.** An unknown type or mode, a
 *   malformed custom pattern or a negative `preserveLast` throws instead of
 *   silently redacting less.
 * - **`redactObject()` copies, never mutates:**
 *   - Strings are redacted; so are object and Map keys (two keys that
 *     redact alike become `[EMAIL]`, `[EMAIL]_2`, …).
 *   - Sensitive properties are replaced whole: `[REDACTED]`
 *     (`placeholder`/`hash` — never hashed), `********` (`mask`), or dropped
 *     (`remove`); `null`, `undefined` and booleans stay. Defaults:
 *     {@link DEFAULT_SENSITIVE_KEYS}; `sensitiveKeys` ADDS to them. A key
 *     matches when its letters-and-digits form ends with a sensitive name
 *     (`newPassword`, `x-api-key`, `refresh_token`; not `maxTokens`).
 *   - A property name gives keyword context to the value under it, so a bare
 *     `{ phone: '2125550100' }` or `{ mobile: 2125550100 }` is caught.
 *     Integers of 9+ digits are scanned too and become strings when redacted.
 *   - Arrays, Maps and Sets are copied; Errors keep their prototype with
 *     `message`, `stack` and `cause` redacted; URLs become their redacted
 *     string; other class instances become plain objects of their own
 *     enumerable properties. Dates, RegExps and binary buffers are returned
 *     as-is.
 *   - A reference back to an enclosing object becomes `'[Circular]'`, and
 *     containers nested over 512 levels become `'[Truncated]'`, so cyclic or
 *     hostile input can neither loop nor overflow the stack.
 * - **Safe on hostile input.** Every built-in pattern is bounded and
 *   boundary-anchored, so scanning time grows linearly with the text — a
 *   near-miss email, card or JWT repeated for a megabyte cannot trigger
 *   catastrophic backtracking. Your `customPatterns` run as written: keep
 *   them free of nested quantifiers such as `(a+)+`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export { PLACEHOLDER_TAGS } from './redact.js'
export {
  CIRCULAR,
  MAX_DEPTH,
  SENSITIVE_MASK,
  SENSITIVE_PLACEHOLDER,
  TRUNCATED,
} from './redact-object.js'
export * from './secrets.js'
export * from './sensitive-keys.js'
export * from './validators.js'

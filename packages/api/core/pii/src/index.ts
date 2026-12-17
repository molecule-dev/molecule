/**
 * PII detection and redaction core interface for molecule.dev.
 *
 * Defines the standard interface for finding and masking personal and secret
 * data — emails, phone numbers, SSNs, card numbers, IBANs, IP addresses, API
 * keys, JWTs and caller-defined patterns — before text is persisted, logged,
 * or sent to an LLM. Bond a concrete provider such as
 * `@molecule/api-pii-default` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import { detectPii, redactPii, redactPiiObject, setProvider } from '@molecule/api-pii'
 * import { provider } from '@molecule/api-pii-default'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Redact a prompt BEFORE it leaves your server.
 * const { text, redactedCount } = redactPii(
 *   'Refund jane@example.com, card 4111 1111 1111 1111',
 * )
 * // text === 'Refund [EMAIL], card [CREDIT_CARD]', redactedCount === 2
 *
 * // Keep a card's last four for support screens.
 * redactPii('Card 4111-1111-1111-1111', { types: ['credit_card'], mode: 'mask', preserveLast: 4 })
 * // → { text: 'Card ****-****-****-1111', … }
 *
 * // Redact a whole record before logging or storing it: strings are scanned,
 * // and sensitive properties (password, token, authorization, …) are replaced whole.
 * const safe = redactPiiObject({ email: 'jane@example.com', password: 'hunter2', note: 'call +1 212 555 0100' })
 * // → { email: '[EMAIL]', password: '[REDACTED]', note: 'call [PHONE]' }
 *
 * // Only find, don't replace.
 * const matches = detectPii('Server 203.0.113.7 rejected sk-proj-…', { types: ['ip_address', 'api_key'] })
 * ```
 * @remarks
 * - **Redact at the boundary, before the data leaves.** Call `redactPii()` on
 *   every prompt, tool result or user message you send to an LLM provider,
 *   and `redactPiiObject()` on records you log or persist for analytics —
 *   redacting after the fact cannot recall what was already sent or stored.
 * - **Never skip redaction because no provider is bonded.** `detectPii()`,
 *   `redactPii()` and `redactPiiObject()` THROW when nothing is bonded;
 *   don't wrap them in a `catch` that forwards the raw text — that sends PII
 *   exactly when the setup is broken.
 * - **Detection is pattern-based, not a guarantee.** Providers find
 *   structured identifiers; free-text names, street addresses and dates of
 *   birth are NOT detected. Add a `customPatterns` entry for your own
 *   identifiers (employee IDs, case numbers), and put known-sensitive fields
 *   in `sensitiveKeys` so they are redacted whatever they contain.
 * - **Matches never overlap and are sorted by `start`.** `start`/`end` index
 *   the ORIGINAL input (in `redact()` results too), so `text.slice(start, end)`
 *   on the input is the matched value.
 * - **`customPatterns` always run** when given; `types` selects only the
 *   built-in detectors, and an unknown type throws rather than silently
 *   detecting nothing.
 * - **Choose the mode by what the reader needs.** `placeholder` (default)
 *   for LLM prompts and logs; `mask` with `preserveLast` for UI
 *   ("card ending 1111") — it keeps the value's length and shape; `hash` when
 *   records must stay joinable (needs a 16+ character salt, otherwise it
 *   throws); `remove` to drop matches entirely.
 * - **Redaction is one-way.** Keep the original in your own protected store
 *   if you need it back; never put raw values in the placeholder text.
 * - All methods are synchronous and never mutate their input.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

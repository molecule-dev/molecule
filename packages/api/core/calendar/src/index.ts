/**
 * Calendar core interface for molecule.dev (server-side).
 *
 * Defines a stack-neutral contract for OAuth-backed calendar bonds (Google,
 * Microsoft, iCloud, etc.) consumed by handlers and background jobs. Bond a
 * provider at startup, then call the convenience wrappers from anywhere.
 *
 * @example
 * ```typescript
 * import { setProvider, listEvents, type CalendarUserCredentials } from '@molecule/api-calendar'
 * import { provider } from '@molecule/api-calendar-google'
 *
 * setProvider(provider)
 *
 * export async function loadUpcomingEvents(
 *   credentials: CalendarUserCredentials,
 *   saveCredentials: (next: CalendarUserCredentials) => Promise<void>,
 * ) {
 *   const result = await listEvents(credentials, 'primary', {
 *     timeMin: '2026-05-01T00:00:00Z',
 *     timeMax: '2026-05-08T00:00:00Z',
 *   })
 *   if (result.credentials) {
 *     await saveCredentials(result.credentials)
 *   }
 *   return result.data
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Persist rotated credentials:** every method returns `{ data, credentials? }`; whenever `credentials` is present, re-encrypt and persist immediately, retaining the existing `refreshToken` if omitted.
 * - **PKCE & atomic callback state:** with `@molecule/api-oauth-client`, send `S256` PKCE + random `state` in `getAuthorizationUrl()`, and atomically consume pending state once before `getToken(..., { codeVerifier })`.
 * - **Granted-scope & per-user encryption:** verify required calendar scopes in `tokens.scope`, encrypt tokens with per-user AAD (`encrypt(tok, \`calendar:${userId}\`)`), and never share tokens across users.
 * - **Expiry conversion & refresh retention:** convert ISO `OAuthTokens.expiresAt` to epoch-ms via `Date.parse()` (and back via `toISOString()` on rotation); retain stored `refreshToken` when provider omits it.
 * - **Disconnect revocation:** call `revokeToken()` on disconnect before deleting stored tokens; discover calendar IDs with `listCalendars(credentials)` and pass ISO 8601 timestamps.
 * - **Booking-time availability recheck:** re-check `findFreeSlots()` or overlapping `listEvents()` immediately before `createEvent()` inside a booking guard so concurrent bookings never double-book.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] Creating, editing, and deleting events persist across reload at the right date/time
 *   with IANA `timeZone` and ISO 8601 start/end (no UTC/offset shift).
 * - [ ] `findFreeSlots` excludes times overlapping existing busy events.
 * - [ ] External OAuth flows verify against app-stored events/tokens where live Google/MS
 *   consent cannot run in-sandbox; per-user credentials never leak to clients or other users.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

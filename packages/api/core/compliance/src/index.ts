/**
 * Compliance core interface for molecule.dev.
 *
 * Provides the `ComplianceProvider` interface for GDPR and data compliance
 * operations including user data export, deletion, consent management,
 * and data processing logs. Bond a concrete provider
 * (e.g. `@molecule/api-compliance-gdpr`) at startup via `setProvider()`.
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider, exportUserData, deleteUserData, getConsent, setConsent } from '@molecule/api-compliance'
 * import { provider } from '@molecule/api-compliance-gdpr'
 *
 * // Wire the provider at startup
 * setProvider(provider)
 *
 * // Export user data for a data portability request
 * const exportData = await exportUserData('user-123', 'json')
 *
 * // Handle a deletion request (right to erasure)
 * const result = await deleteUserData('user-123', { retainLegalObligations: true })
 *
 * // Manage user consent
 * await setConsent('user-123', { purpose: 'marketing', granted: false })
 * const consent = await getConsent('user-123')
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Authenticated subject only:** derive `userId` strictly from the verified session.
 *   Never export or delete data for a client-supplied `userId` without an explicit admin
 *   authorization check.
 * - **Real collectors and output field allowlists:** bond a provider wired with real data
 *   collectors (not an unconfigured empty default), page full reads past default limits,
 *   and return explicit field allowlists (never export password hashes, 2FA secrets, OAuth
 *   tokens, or push keys).
 * - **Dependency-ordered erasures:** pass `DeletionOptions.categories` in child-to-parent
 *   order (app content tables first, then `'authentication'` credentials/devices, then
 *   `'profile'` last) so foreign keys and active sessions clear before the user record.
 * - **Explicit skipped and retained reporting:** require explicit UI confirmation before
 *   calling `deleteUserData()`, inspect `DeletionResult.status` (`'completed' | 'partial' |
 *   'failed'`), and report `deletedCategories`, `retainedCategories`, and any skipped
 *   requested categories absent from `deletedCategories`.
 * - **Server-side consent enforcement:** check `getConsent(userId)` server-side before
 *   running consent-scoped processing (marketing sends, analytics); wire `setProvider()`
 *   once at startup before calling convenience functions.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] A logged-in user can export their own data from the UI and the export contains
 *   their data (and only theirs, with no credentials or secrets).
 * - [ ] Requesting an export or deletion for a different user's id is rejected server-side,
 *   not merely hidden in the UI.
 * - [ ] The deletion flow requires an explicit confirmation, completes, and removes the
 *   user's content after a full reload; retained or skipped categories are stated explicitly.
 * - [ ] Toggling a consent purpose off persists across reload and stops the consent-scoped
 *   behavior server-side.
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

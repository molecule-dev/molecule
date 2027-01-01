/**
 * GDPR compliance provider for molecule.dev.
 *
 * Implements the `ComplianceProvider` interface with in-memory storage
 * for consent records, processing logs, and data export/deletion
 * bookkeeping. Supports configurable data collectors, legal obligation
 * retention, and data category filtering for GDPR Article 15-20 compliance.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Register real collectors via `createProvider({ dataCollectors, legalObligationCategories })`:**
 *   the bare `provider` export has zero collectors, so `exportUserData()` returns an empty
 *   `data` object and `deleteUserData()` returns `status: 'failed'`. Register one collector
 *   per category (multiple collectors for the same category overwrite export keys).
 * - **Output field allowlists:** project explicit safe columns in every
 *   `DataCollector.collect(userId)` (omit password hashes, 2FA secrets, OAuth tokens, and
 *   push keys) and page table reads past default row limits.
 * - **Dependency-ordered erasures:** `deleteUserData(userId, { categories })` runs
 *   `DataCollector.delete(userId)` sequentially in the exact `categories` order supplied.
 *   Order child tables before `'authentication'` and `'profile'` last (anonymize the
 *   user row before deleting when legally retained rows hold foreign keys).
 * - **Explicit skipped and retained reporting:** legally retained categories appear in
 *   `retainedCategories`; requested non-retained categories lacking a `delete` hook are
 *   never placed in `deletedCategories` and downgrade `status` to `'partial'` or `'failed'`
 *   (`completedAt` is `undefined` on `'failed'`).
 * - **In-memory bookkeeping:** consent records, processing logs, and deletion receipts live
 *   in process memory; persist durable Art. 7 / Art. 30 trails in your database.
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider, exportUserData, deleteUserData, getConsent, setConsent } from '@molecule/api-compliance'
 * import { createProvider } from '@molecule/api-compliance-gdpr'
 *
 * setProvider(createProvider({
 *   legalObligationCategories: ['billing', 'authentication'],
 *   dataCollectors: [
 *     {
 *       category: 'profile',
 *       collect: async (userId) =>
 *         findOne('users', [{ field: 'id', operator: '=', value: userId }]),
 *       delete: async (userId) => { await deleteById('users', userId) },
 *     },
 *   ],
 * }))
 * ```
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

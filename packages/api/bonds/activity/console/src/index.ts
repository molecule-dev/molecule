/**
 * Console activity sink for molecule.dev.
 *
 * Logs captured activity IDs, types, statuses, and timestamps via
 * `@molecule/api-logger`. Recipients, summaries, payloads, and results are
 * kept out of console output. The default sink
 * for standalone scaffolded apps.
 *
 * @example
 * ```typescript
 * import { setSink } from '@molecule/api-activity'
 * import { provider } from '@molecule/api-activity-console'
 *
 * setSink(provider)
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'

/**
 * `@molecule/api-project-archive-external-state-turso` — captures and restores a
 * project's **Turso** (hosted libSQL) databases so archiving a project does not
 * silently drop its data.
 *
 * `@molecule/api-project-archive` destroys the original once `result.verified`
 * is true. State whose provider was never written is captured by nobody,
 * verifies clean, and is then permanently deleted — so every state-owning
 * provider bond needs one of these. This is Turso's.
 *
 * Capture streams `turso db shell <name> .dump` directly to disk via `spawn`,
 * and restore streams the archived SQL file back into `turso db shell <name>`
 * on stdin — preserving schema, indexes, triggers, and rows without buffering
 * dumps in memory or passing secrets through argv.
 *
 * @example
 * ```typescript
 * import { setExternalStateProvider } from '@molecule/api-project-archive'
 * import { createTursoExternalStateProvider } from '@molecule/api-project-archive-external-state-turso'
 *
 * setExternalStateProvider(
 *   createTursoExternalStateProvider({
 *     // A DECLARATION of what the project owns — never a lookup.
 *     databaseNames: (projectId) => [`mol-${projectId}`],
 *   }),
 * )
 * ```
 *
 * @remarks
 * - **`databaseNames` declares; it must never search.** Asking Turso which
 *   databases a project has cannot distinguish "none" from "this token cannot
 *   see them", and the caller destroys the project on a successful capture. An
 *   empty array is the only way to say "owns nothing"; a listed name that does
 *   not exist is an error.
 * - **A zero-byte export is treated as a failure, not an empty database.**
 *   `turso db shell <name> .dump` always emits SQL transaction boilerplate, so
 *   zero bytes means the export did not happen.
 * - **Credentials come from the environment, never argv.** Pass auth tokens via
 *   `env` (or the host environment); `tursoArgs` is for non-secret CLI flags
 *   such as `['--org', 'acme']`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

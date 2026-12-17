/**
 * Configuration for the Turso external-state provider.
 *
 * @module
 */

/** How this deployment finds a project's Turso databases. */
export interface TursoExternalStateConfig {
  /**
   * The Turso database NAMES (or `libsql://` URLs) belonging to `projectId`,
   * as the `turso` CLI knows them.
   *
   * **This is a DECLARATION, not a search.** An empty array means the project
   * genuinely owns none — and it is the ONLY way to say that. Asking Turso
   * "which databases does this project have?" cannot distinguish "none" from
   * "this token cannot see them", and the caller DESTROYS the project on a
   * successful capture, so an inferred absence deletes live data. A name that
   * is listed but does not exist is an ERROR, never an absence.
   *
   * @param projectId - The project being archived or restored.
   * @returns Its Turso database names; `[]` when it owns none.
   */
  databaseNames: (projectId: string) => readonly string[] | Promise<readonly string[]>

  /**
   * The `turso` CLI executable. Defaults to `turso`.
   *
   * Capture uses Turso's own CLI (`turso db shell <name> .dump`) so the export
   * comes from the engine that owns the data, with schema, indexes and
   * constraints intact.
   */
  tursoPath?: string

  /**
   * Extra arguments appended to every `turso db shell` invocation (for example
   * `['--org', 'acme']`).
   *
   * Credentials are NOT passed here. Supply auth tokens via `env` (such as
   * `TURSO_API_TOKEN` or `TURSO_AUTH_TOKEN`), never argv — argv is visible in
   * `ps` to every user on the host.
   */
  tursoArgs?: readonly string[]

  /**
   * Extra environment variables merged into the child `turso` process (where
   * credentials belong).
   */
  env?: NodeJS.ProcessEnv
}

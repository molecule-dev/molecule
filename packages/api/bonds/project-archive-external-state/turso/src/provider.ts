/**
 * The Turso external-state provider: export a project's Turso libSQL databases
 * into the archive via `turso db shell <name> .dump`, and restore them by
 * streaming the archived SQL dump back into `turso db shell <name>`.
 *
 * @module
 */

import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import type {
  ArchivePart,
  ProjectExternalStateCapture,
  ProjectExternalStateCaptureInput,
  ProjectExternalStateProvider,
  ProjectExternalStateRestoreInput,
} from '@molecule/api-project-archive'

import { dumpToFile, restoreFromFile } from './dump.js'
import type { TursoExternalStateConfig } from './types.js'

/** Recorded on every record this provider produces; routes restores back here. */
export const KIND = 'turso'

/** Artifact path prefix for the dumps. */
const PART_PREFIX = 'database/turso/'

/**
 * Read the configured database names and verify the resolver answered with a
 * valid list of Turso database names.
 *
 * @param config - The provider config.
 * @param projectId - The project.
 * @returns The validated database names.
 * @throws {Error} If the resolver returned anything other than an array of valid names.
 */
async function resolveNames(
  config: TursoExternalStateConfig,
  projectId: string,
): Promise<string[]> {
  const names = await config.databaseNames(projectId)
  if (
    !Array.isArray(names) ||
    names.some(
      (name) =>
        typeof name !== 'string' ||
        !name ||
        name.startsWith('-') ||
        // eslint-disable-next-line no-control-regex -- Database names are passed to the Turso CLI.
        /[\u0000-\u001f]/.test(name),
    )
  ) {
    throw new Error(
      `databaseNames(${JSON.stringify(projectId)}) must return an array of Turso database names; ` +
        `it returned ${Object.prototype.toString.call(names)}. Refusing to read that as ` +
        `"this project owns no database" — the caller destroys the project on a successful capture.`,
    )
  }
  if (new Set(names).size !== names.length) {
    throw new Error('databaseNames returned a duplicate Turso database name.')
  }
  return [...names]
}

/** Artifact part path for one database. */
function partPathFor(name: string): string {
  return `${PART_PREFIX}${encodeURIComponent(name)}.sql`
}

/**
 * Create the provider.
 *
 * @param config - How to find a project's Turso databases.
 * @returns A provider ready to bond with `setExternalStateProvider`.
 */
export function createTursoExternalStateProvider(
  config: TursoExternalStateConfig,
): ProjectExternalStateProvider {
  const turso = config.tursoPath ?? 'turso'
  const extraArgs = config.tursoArgs ?? []
  const env = config.env ?? {}

  return {
    kind: KIND,

    async capture(input: ProjectExternalStateCaptureInput): Promise<ProjectExternalStateCapture> {
      const names = await resolveNames(config, input.projectId)

      const parts: ArchivePart[] = []
      const records: ProjectExternalStateCapture['records'] = []
      if (names.length === 0) return { parts, records }

      const scratch = await mkdtemp(join(input.workDir, 'turso-'))
      try {
        for (const name of names) {
          const dumpPath = join(scratch, `${encodeURIComponent(name)}.sql`)
          // `turso db shell <name> .dump` emits portable SQLite SQL (schema +
          // rows + indexes + triggers) directly from the engine owning the data.
          const bytes = await dumpToFile(
            turso,
            ['db', 'shell', name, ...extraArgs, '.dump'],
            dumpPath,
            env,
          )
          const content = new Uint8Array(await readFile(dumpPath))
          if (content.byteLength !== bytes) {
            throw new Error(
              `the export of Turso database ${name} is ${content.byteLength} bytes on disk but ` +
                `${bytes} were streamed. Refusing to archive a file that changed under us.`,
            )
          }
          if (content.byteLength === 0) {
            throw new Error(
              `the export of Turso database ${name} is empty. Refusing to treat a zero-byte export ` +
                `as an empty database — check the database name and Turso credentials.`,
            )
          }
          const path = partPathFor(name)
          parts.push({ path, content, kind: 'database', meta: { engine: KIND, source: name } })
          records.push({ kind: KIND, id: name, part: path })
        }
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }

      return { parts, records }
    },

    async restore(input: ProjectExternalStateRestoreInput): Promise<void> {
      const names = new Set(await resolveNames(config, input.projectId))
      const destinations = new Map<string, string>()

      for (const record of input.records) {
        if (!record.part) {
          throw new Error(
            `the archive records Turso database ${record.id} with no export to restore from`,
          )
        }
        if (!names.has(record.id)) {
          throw new Error(
            `the archive holds the Turso database ${record.id}, but databaseNames(${JSON.stringify(input.projectId)}) ` +
              `does not name it. Refusing to report the project restored while one of its ` +
              `databases has nowhere to go.`,
          )
        }
        if (record.kind !== KIND || destinations.has(record.id)) {
          throw new Error('The archived Turso database has an unexpected or duplicate destination.')
        }
        const path = input.partPath(record.part)
        const part = isAbsolute(path)
          ? await lstat(path).catch((_error) => {
              // Treat inaccessible files as invalid parts without exposing their paths.
              return undefined
            })
          : undefined
        if (!part?.isFile()) {
          throw new Error('The Turso part resolver must name an absolute file path.')
        }
        destinations.set(record.id, path)
      }

      for (const [name, path] of destinations) {
        await restoreFromFile(turso, ['db', 'shell', name, ...extraArgs], path, env)
      }
    },
  }
}

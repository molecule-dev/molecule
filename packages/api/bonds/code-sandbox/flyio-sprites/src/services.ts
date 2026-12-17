/**
 * Supervised long-running processes (dev servers) on a sprite.
 *
 * On Sprites 2, each named service has its own `endpoint` (`{ port, protocol }`),
 * `process` (`{ argv, cwd, env }`), and (for HTTP services) its own public/private
 * URL (`https://{service}--{sprite}--default--{org}.sprites.app`), while the
 * built-in `http` service serves the Sprite's main URL.
 *
 * On legacy Sprites 1 clients, `PUT .../services/{name}` on a RUNNING service
 * silently keeps the old definition and `/restart` 404s, so `ensureService`
 * stops, deletes, recreates, and verifies the definition took. Both Sprites 2
 * (`SpritesV2Client` or a handle carrying `putService`) and legacy `SpriteLike`
 * handles are supported seamlessly.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'

import type { SpritesV2Client, SpriteV2ServiceDefinition, SpriteV2ServiceRecord } from './client.js'
import { SpritesApiError } from './client.js'
import type { SpriteLike } from './provider.js'

/** A service definition the caller wants live. */
export interface ServiceSpec {
  /** Service name (e.g. `http`, `vite`, `web`). */
  name: string
  /** Executable. */
  cmd: string
  /** Arguments. */
  args: string[]
  /** Working directory. */
  dir?: string
  /** Environment variables. */
  env?: Record<string, string>
  /** Port the service listens on. */
  httpPort?: number
  /** Transport protocol for Sprites 2 endpoints (`'http'` default, or `'tcp'`). */
  protocol?: 'http' | 'tcp'
  /** Restart policy on Sprites 2 (`'always'` default, `'on-failure'`, or `'never'`). */
  restart?: 'always' | 'on-failure' | 'never'
  /** Desired runtime state on Sprites 2 (`'running'` default, or `'stopped'`). */
  desiredState?: 'running' | 'stopped'
  /** Services that must start before this one (Sprites 2). */
  needs?: string[]
  /** Human/agent description shown in Sprites 2 service discovery. */
  description?: string
  /**
   * When `true` on Sprites 2 for a non-`http` HTTP service, exposes the service's
   * dedicated URL anonymously (`url_settings.services[name].auth = 'public'`).
   */
  publicUrl?: boolean
}

/**
 * Target accepted by {@link ensureService}: either a legacy/adapter {@link SpriteLike}
 * or a Sprites 2 `{ client, name }` target.
 */
export type ServiceTarget = SpriteLike | { client: SpritesV2Client; name: string }

/** Checks whether a target is a Sprites 2 `{ client, name }` descriptor. */
function isV2Target(target: ServiceTarget): target is { client: SpritesV2Client; name: string } {
  const candidate = (target as { client?: unknown }).client
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as { putService?: unknown }).putService === 'function' &&
    typeof (candidate as { getService?: unknown }).getService === 'function'
  )
}

/** Checks whether a caught error indicates a missing service (404 / not found). */
function isServiceNotFound(error: unknown): boolean {
  if (error instanceof SpritesApiError) {
    return (
      error.statusCode === 404 || error.code === 'not_found' || error.code === 'service_not_found'
    )
  }
  const e = error as { statusCode?: number; status?: number; message?: string } | null
  if ((e?.statusCode ?? e?.status) === 404) return true
  return /not found/i.test(String(e?.message ?? error ?? ''))
}

/**
 * Reads a legacy service's definition, or `null` when it does not exist.
 *
 * @param sprite - The legacy sprite handle.
 * @param name - The service name.
 * @returns The definition, or `null`.
 */
async function getLegacyServiceOrNull(
  sprite: SpriteLike,
  name: string,
): Promise<Omit<ServiceSpec, 'name'> | null> {
  try {
    return (await sprite.getService(name)) as Omit<ServiceSpec, 'name'>
  } catch (error) {
    if (isServiceNotFound(error)) return null
    throw error
  }
}

/**
 * Checks whether a legacy service definition matches the requested spec.
 *
 * @param definition - The service reported by Sprites.
 * @param desired - The requested service.
 * @returns Whether the applied definition matches.
 */
function matchesLegacyDefinition(
  definition: Omit<ServiceSpec, 'name'> | null,
  desired: ServiceSpec,
): boolean {
  if (!definition) return false
  if (
    definition.cmd !== desired.cmd ||
    JSON.stringify(definition.args) !== JSON.stringify(desired.args) ||
    (definition.dir ?? '') !== (desired.dir ?? '') ||
    (desired.httpPort !== undefined && definition.httpPort !== desired.httpPort)
  )
    return false
  if (desired.env === undefined) return true
  const currentEnv = definition.env ?? {}
  return (
    Object.keys(currentEnv).length === Object.keys(desired.env).length &&
    Object.entries(desired.env).every(
      ([key, value]) => Object.hasOwn(currentEnv, key) && currentEnv[key] === value,
    )
  )
}

/**
 * Checks whether a Sprites 2 service record matches the requested spec.
 *
 * @param record - The service record returned by Sprites 2.
 * @param desired - The requested service.
 * @returns Whether the applied definition matches.
 */
function matchesV2Definition(record: SpriteV2ServiceRecord | null, desired: ServiceSpec): boolean {
  if (!record) return false
  const expectedArgv = [desired.cmd, ...desired.args]
  if (JSON.stringify(record.process?.argv ?? null) !== JSON.stringify(expectedArgv)) {
    return false
  }
  if ((record.process?.cwd ?? '') !== (desired.dir ?? '')) {
    return false
  }
  if (desired.httpPort !== undefined) {
    if (record.endpoint?.port !== desired.httpPort) return false
    const expectedProto = desired.protocol ?? 'http'
    if ((record.endpoint?.protocol ?? 'http') !== expectedProto) return false
  }
  if (desired.env !== undefined) {
    const currentEnv = record.process?.env ?? {}
    if (
      Object.keys(currentEnv).length !== Object.keys(desired.env).length ||
      !Object.entries(desired.env).every(
        ([key, value]) => Object.hasOwn(currentEnv, key) && currentEnv[key] === value,
      )
    ) {
      return false
    }
  }
  return true
}

/**
 * Upserts a named service on Sprites 2 (`PUT /v1/sprites/{name}/services/{serviceName}`),
 * optionally configures public URL auth for non-`http` HTTP services, and verifies the
 * stored definition took effect.
 *
 * @param client - The Sprites 2 HTTP client.
 * @param spriteName - The target sprite name.
 * @param spec - The desired service specification.
 * @returns The verified Sprites 2 service record (carrying `public_url` for HTTP services).
 */
export async function ensureServiceV2(
  client: SpritesV2Client,
  spriteName: string,
  spec: ServiceSpec,
): Promise<SpriteV2ServiceRecord> {
  let existing: SpriteV2ServiceRecord | null = null
  try {
    existing = await client.getService(spriteName, spec.name)
  } catch (error) {
    if (!isServiceNotFound(error)) throw error
  }

  const desiredDef: SpriteV2ServiceDefinition = {
    process: {
      argv: [spec.cmd, ...spec.args],
      ...(spec.dir ? { cwd: spec.dir } : {}),
      ...(spec.env ? { env: spec.env } : {}),
    },
    ...(spec.httpPort !== undefined
      ? { endpoint: { port: spec.httpPort, protocol: spec.protocol ?? 'http' } }
      : {}),
    restart: spec.restart ?? 'always',
    desired_state: spec.desiredState ?? 'running',
    ...(spec.needs ? { needs: spec.needs } : {}),
    ...(spec.description ? { description: spec.description } : {}),
  }

  if (!matchesV2Definition(existing, spec)) {
    await client.putService(spriteName, spec.name, desiredDef)
  }

  if (spec.publicUrl && spec.name !== 'http' && (spec.protocol ?? 'http') === 'http') {
    await client.updateSprite(spriteName, {
      url_settings: { services: { [spec.name]: { auth: 'public' } } },
    })
  }

  let final: SpriteV2ServiceRecord | null = null
  try {
    final = await client.getService(spriteName, spec.name)
  } catch (error) {
    if (!isServiceNotFound(error)) throw error
  }

  if (!matchesV2Definition(final, spec)) {
    throw new Error(
      t(
        'codeSandbox.sprites.error.serviceDefinition',
        { name: spec.name },
        {
          defaultValue:
            'Service "{{name}}" did not take the requested definition — a running service silently keeps its old command (stop it first).',
        },
      ),
    )
  }

  return final!
}

/**
 * Ensures a service exists with EXACTLY this definition and is running.
 *
 * Works with both Sprites 2 (`{ client, name }`) targets and legacy
 * {@link SpriteLike} handles (stopping, deleting, recreating, and verifying
 * when the definition differs).
 *
 * @param target - The sprite target.
 * @param spec - The desired service.
 */
export async function ensureService(target: ServiceTarget, spec: ServiceSpec): Promise<void> {
  if (isV2Target(target)) {
    await ensureServiceV2(target.client, target.name, spec)
    return
  }

  const sprite = target
  const existing = await getLegacyServiceOrNull(sprite, spec.name)
  const definitionMatches = matchesLegacyDefinition(existing, spec)

  if (existing && !definitionMatches) {
    // Stop first — on Sprites 1 a PUT while running is silently ignored.
    await sprite.stopService(spec.name).catch((_error) => {
      // Explicit, documented noop: stopping a service that is not running
      // fails, and "not running" is exactly the state the upsert needs.
    })
    await sprite.deleteService(spec.name).catch((_error) => {
      // Same: deletion is best-effort clearance for the re-create below; the
      // create surfaces any real failure.
    })
  }

  if (!existing || !definitionMatches) {
    const stream = await sprite.createService(spec.name, {
      cmd: spec.cmd,
      args: spec.args,
      ...(spec.dir ? { dir: spec.dir } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      ...(spec.httpPort !== undefined ? { httpPort: spec.httpPort } : {}),
    })
    // Drain the startup log stream so the create settles; the definition
    // check below is the actual success signal.
    try {
      for await (const _event of stream as AsyncIterable<unknown>) {
        // drain
      }
    } catch (_error) {
      // Explicit, documented noop: a broken log stream does not say the
      // service failed — the read-back below decides.
    }
  }

  const final = await getLegacyServiceOrNull(sprite, spec.name)
  if (!matchesLegacyDefinition(final, spec)) {
    throw new Error(
      t(
        'codeSandbox.sprites.error.serviceDefinition',
        { name: spec.name },
        {
          defaultValue:
            'Service "{{name}}" did not take the requested definition — a running service silently keeps its old command (stop it first).',
        },
      ),
    )
  }
}

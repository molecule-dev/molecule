/**
 * Fly Sprites 2 sandbox provider.
 *
 * Drives sprites.dev — persistent, hardware-isolated Linux microVMs with
 * durable or ephemeral root filesystems, automatic memory suspend/resume,
 * checkpointing and cross-sprite forking, custom OCI images, per-service URLs,
 * and strict egress policies — through the native SDK-free Sprites 2 REST +
 * WebSocket API (`Sprites-Api-Version: 2026-12-01`).
 *
 * Also retains full structural compatibility when a legacy Sprites 1
 * {@link SpritesClientLike} test double is injected into {@link createProvider}.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { posix as posixPath } from 'node:path'

import { getLogger } from '@molecule/api-bond'
import type {
  CommitTemplateOptions,
  DirEntry,
  EgressVerdict,
  ExecOptions,
  ExecResult,
  HibernationOutcome,
  ListTemplatesOptions,
  PortMapping,
  ProductionHostingCapabilities,
  Sandbox,
  SandboxCapacity,
  SandboxConfig,
  SandboxDescriptor,
  SandboxIdleAction,
  SandboxProvider,
  SandboxQuery,
  SandboxResources,
  SandboxTemplate,
  SpawnHandle,
  SpawnOptions,
} from '@molecule/api-code-sandbox'
import { t } from '@molecule/api-i18n'

import { SPRITES_ACCESS_SHIM_PATH, SPRITES_ACCESS_SHIM_SOURCE } from './access-shim.js'
import type {
  SpriteV2Checkpoint,
  SpriteV2Config,
  SpriteV2Record,
  SpriteV2ServiceDefinition,
} from './client.js'
import {
  decodeSpriteLabels,
  DEFAULT_SPRITES_BASE_URL,
  encodeSpriteLabels,
  SPRITES_FS_WRITE_MAX_BYTES,
  SpritesApiError,
  SpritesV2Client,
} from './client.js'
import { spriteNameFor } from './names.js'
import type { PolicyRule, SpritesAutoIdle, SpritesConfig } from './types.js'

const logger = getLogger()

/** Default sprite-name prefix for provider-owned sandboxes. */
const DEFAULT_NAME_PREFIX = 'mol-'

/** Hostname suffix every sprite URL lives under; Vite must allow it. */
const SPRITES_URL_SUFFIX = '.sprites.app'

/** Checkpoint ID used on dedicated cold template-holder sprites. */
const TEMPLATE_CHECKPOINT_ID = 'tpl'

/** How long the egress probe's in-sprite curl may take per target, seconds. */
const EGRESS_PROBE_TIMEOUT_SECONDS = 8

/**
 * How long verifyEgress waits for a just-applied network policy to propagate to
 * the sprite dataplane before concluding the canary is genuinely reachable.
 */
const EGRESS_POLICY_PROPAGATION_MS = 30_000

/** Interval between canary re-probes while waiting for policy propagation. */
const EGRESS_POLICY_POLL_MS = 3_000

/** Maximum time to wait for a `name_being_deleted` Sprite name to become reusable. */
const DELETE_SETTLE_TIMEOUT_MS = 15_000

/** Poll interval while waiting for a recently deleted Sprite name to clear. */
const DELETE_SETTLE_POLL_MS = 500

/** Timeout for `importFiles`' in-sprite `tar -xf`, in ms. */
const IMPORT_EXTRACT_TIMEOUT_MS = 120_000

/** Threshold below which `writeFile` writes in one default-user exec round trip (keeps user ownership). */
const INLINE_EXEC_WRITE_MAX_BYTES = 4_096

/**
 * Fly Sprites 2 enforces an 8,192-byte per-element ceiling on `POST /exec`'s
 * `argv` array (`invalid_argv`). Commands or inline setup scripts above this
 * threshold are staged via `PUT /fs/write` (up to 16 MiB) and executed from a
 * temporary script so callers never hit the platform's per-argument byte limit.
 */
const SPRITES_EXEC_MAX_ARG_BYTES = 8_000

/** Chunk size when uploading files/archives larger than `PUT /fs/write`'s 16 MiB cap. */
const FS_WRITE_CHUNK_BYTES = 15 * 1024 * 1024

/** System directory prefixes where root ownership from `PUT /fs/write` is intentional. */
const SYSTEM_DIR_RE = /^\/(?:etc|usr|opt|var|root|bin|sbin|lib|lib64|boot|sys|proc)(?:\/|$)/

/** POSIX shell script for `readDir` — prints `kind\tsize\0name\0symlinkTarget\0` per entry. */
const READ_DIR_SCRIPT = [
  'p="$1"',
  '[ -e "$p" ] || [ -L "$p" ] || { printf \'ENOENT: no such directory: %s\\n\' "$p" >&2; exit 2; }',
  '[ -d "$p" ] || { printf \'ENOTDIR: not a directory: %s\\n\' "$p" >&2; exit 20; }',
  'for f in "$p"/* "$p"/.[!.]* "$p"/..?*; do',
  '  [ -e "$f" ] || [ -L "$f" ] || continue',
  '  name="${f##*/}"',
  '  if [ -L "$f" ]; then',
  '    tgt=$(readlink "$f" 2>/dev/null || true)',
  '    [ -d "$f" ] && kind=d || kind=f',
  '  elif [ -d "$f" ]; then',
  '    tgt=""; kind=d',
  '  else',
  '    tgt=""; kind=f',
  '  fi',
  '  sz=""',
  '  [ "$kind" = f ] && sz=$(stat -c %s -- "$f" 2>/dev/null || true)',
  '  printf \'%s\\t%s\\0%s\\0%s\\0\' "$kind" "$sz" "$name" "$tgt"',
  'done',
].join('\n')

/** Shell-safe single-quote for paths interpolated into `sh -c` commands. */
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** The exec result slice the legacy provider adapter reads. */
export interface SpriteExecResultLike {
  stdout: string | Buffer
  stderr: string | Buffer
  exitCode: number
}

/** The directory-entry slice the legacy provider adapter reads from `readdir`. */
export interface SpriteDirentLike {
  name: string
  isDirectory(): boolean
}

/** The filesystem slice the legacy provider adapter consumes. */
export interface SpriteFilesystemLike {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string | Uint8Array): Promise<void>
  readdir(path: string, options: { withFileTypes: true }): Promise<SpriteDirentLike[]>
  rm(path: string): Promise<void>
}

/**
 * Legacy Sprites 1 sprite handle slice, kept for backwards compatibility with
 * injected test doubles and cross-language parity harnesses.
 */
export interface SpriteLike {
  readonly name: string
  url?: string
  status?: string
  execFile(
    file: string,
    args: string[],
    options?: { cwd?: string; env?: Record<string, string>; timeout?: number },
  ): Promise<SpriteExecResultLike>
  filesystem(workingDir?: string): SpriteFilesystemLike
  updateNetworkPolicy(policy: { rules: PolicyRule[] }): Promise<void>
  updateResourcesPolicy(policy: {
    memory?: { limitMB: number; autoscale?: boolean }
  }): Promise<void>
  getService(serviceName: string): Promise<unknown>
  createService(serviceName: string, config: unknown, duration?: string): Promise<unknown>
  stopService(serviceName: string, timeout?: string): Promise<unknown>
  deleteService(serviceName: string): Promise<void>
}

/**
 * Legacy Sprites 1 client slice, kept for backwards compatibility with injected
 * test doubles and cross-language parity harnesses.
 */
export interface SpritesClientLike {
  sprite(name: string): SpriteLike
  createSprite(
    name: string,
    options?: {
      config?: { ramMB?: number; cpus?: number; region?: string; storageGB?: number }
      environment?: Record<string, string>
      urlSettings?: { auth?: string }
      waitForCapacity?: boolean
    },
  ): Promise<SpriteLike>
  getSprite(name: string): Promise<SpriteLike>
  listSprites(options?: {
    prefix?: string
    maxResults?: number
    continuationToken?: string
  }): Promise<{
    sprites: { name: string; status?: string }[]
    hasMore: boolean
    nextContinuationToken?: string
  }>
  deleteSprite(name: string): Promise<void>
}

/**
 * Maps a sprite status string (Sprites 1 or Sprites 2) onto the core's four-state union.
 *
 * - `'running'` → `'running'`
 * - `'suspended'`, `'warm'`, `'warm_stopped'` → `'sleeping'`
 * - `'cold'`, `'stopped'`, `'deleting'`, `'error'` → `'stopped'`
 * - anything else (transitional states / `undefined`) → `'creating'`
 *
 * @param status - The sprite's reported status.
 * @returns The core sandbox status.
 */
export function mapSpriteStatus(status: string | undefined): Sandbox['status'] {
  switch ((status ?? '').toLowerCase()) {
    case 'running':
      return 'running'
    case 'warm':
    case 'warm_stopped':
    case 'suspended':
      return 'sleeping'
    case 'cold':
    case 'stopped':
    case 'deleting':
    case 'error':
      return 'stopped'
    default:
      return 'creating'
  }
}

/** Maps a Molecule `SandboxIdleAction` onto Sprites 2's `config.auto_idle`. */
function toSpritesAutoIdle(action: SandboxIdleAction): SpritesAutoIdle {
  switch (action) {
    case 'off':
      return false
    case 'stop':
      return 'warm'
    case 'suspend':
      return 'suspend'
  }
}

/** Normalizes Sprites 2's `config.auto_idle` (`true` and `'suspend'` are equivalent). */
function normalizeAutoIdle(value: SpritesAutoIdle | undefined): SpritesAutoIdle {
  if (value === undefined || value === true) return 'suspend'
  return value
}

/** Detects 404 / not-found errors from either {@link SpritesV2Client} or legacy clients. */
const isNotFound = (error: unknown): boolean => {
  if (error instanceof SpritesApiError) {
    return error.statusCode === 404 || error.code === 'not_found'
  }
  const e = error as { statusCode?: number; status?: number; code?: string } | null
  return (e?.statusCode ?? e?.status) === 404 || e?.code === 'not_found'
}

/** Detects `already_exists` name collisions on create. */
const isAlreadyExists = (error: unknown): boolean => {
  if (error instanceof SpritesApiError && error.code === 'already_exists') return true
  return /already exists/i.test(String((error as Error)?.message ?? ''))
}

/** Detects `name_being_deleted` 409 conflicts while a previous delete settles. */
const isNameBeingDeleted = (error: unknown): boolean => {
  if (error instanceof SpritesApiError && error.code === 'name_being_deleted') return true
  return /name_being_deleted|being deleted/i.test(String((error as Error)?.message ?? ''))
}

/** Collects a legacy SDK exec result into the core's string-based shape. */
const toExecResult = (result: SpriteExecResultLike): ExecResult => ({
  stdout: String(result.stdout ?? ''),
  stderr: String(result.stderr ?? ''),
  exitCode: result.exitCode ?? 0,
})

/** An environment variable name must be a shell identifier to be `export`able. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Refuse an environment variable name that is not a shell identifier.
 *
 * @param env - The variables a caller asked for.
 * @throws {Error} When a name is not a shell identifier.
 */
function assertEnvNames(env: Record<string, string>): void {
  for (const name of Object.keys(env)) {
    if (ENV_NAME_PATTERN.test(name)) continue
    throw new Error(
      t(
        'codeSandbox.flyio.error.badEnvName',
        { name },
        {
          defaultValue:
            'Invalid environment variable name "{{name}}" — must match [A-Za-z_][A-Za-z0-9_]*.',
        },
      ),
    )
  }
}

/**
 * Renders env vars as the `export K='v'` lines molecule platform layers source
 * from `/etc/mol/env`.
 *
 * @param env - The variables.
 * @returns The file content.
 * @throws {Error} When a name is not a shell identifier.
 */
export function renderPlatformEnv(env: Record<string, string>): string {
  assertEnvNames(env)
  return (
    Object.entries(env)
      .map(([k, v]) => `export ${k}='${v.replace(/[\r\n]/g, '').replace(/'/g, `'"'"'`)}'`)
      .join('\n') + '\n'
  )
}

/**
 * Derives the cold template-holder sprite name for a caller `templateId`.
 * Includes an 8-char SHA-256 suffix so distinct ids that sanitize identically
 * (e.g. `a/b` vs `a_b`) never collide.
 */
function templateSpriteNameFor(templatePrefix: string, templateId: string): string {
  const digest = createHash('sha256').update(templateId).digest('hex').slice(0, 8)
  const slug = templateId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/--+/g, '-')
  const maxSlugLen = Math.max(1, 63 - templatePrefix.length - digest.length - 1)
  const trimmedSlug = (slug || 'tpl').slice(0, maxSlugLen).replace(/-+$/g, '') || 'tpl'
  return `${templatePrefix}${trimmedSlug}-${digest}`
}

/** Parses `READ_DIR_SCRIPT`'s NUL-delimited output into `DirEntry[]`. */
function parseReadDirOutput(raw: Uint8Array): DirEntry[] {
  if (raw.byteLength === 0) return []
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
  const parts = text.split('\0')
  const entries: DirEntry[] = []
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const header = parts[i]
    const name = parts[i + 1]
    const symlinkTarget = parts[i + 2]
    if (!header || !name) continue
    const [kind, sizeStr] = header.split('\t')
    const type: 'file' | 'directory' = kind === 'd' ? 'directory' : 'file'
    const size = sizeStr ? Number.parseInt(sizeStr, 10) : undefined
    entries.push({
      name,
      type,
      ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
      ...(symlinkTarget ? { symlinkTarget } : {}),
    })
  }
  return entries
}

/** Parses a template checkpoint comment JSON into `{ id, label }`. */
function parseTemplateComment(
  comment: string | undefined,
  fallbackId: string,
): { id: string; label?: string } {
  if (comment) {
    try {
      const parsed = JSON.parse(comment) as { id?: unknown; label?: unknown }
      if (typeof parsed.id === 'string' && parsed.id) {
        return {
          id: parsed.id,
          ...(typeof parsed.label === 'string' ? { label: parsed.label } : {}),
        }
      }
    } catch (_error) {
      // Plain-text checkpoint comment fallback.
    }
  }
  return { id: fallbackId }
}

/** Maps a Sprites 2 record onto a passive {@link SandboxDescriptor}. */
function toDescriptor(record: SpriteV2Record, prefix: string): SandboxDescriptor {
  const labels = decodeSpriteLabels(record.labels)
  const projectId =
    labels['mol-project'] ??
    (record.name.startsWith(prefix) ? record.name.slice(prefix.length) || null : null)
  const status = mapSpriteStatus(record.status)
  const createdAt =
    record.created_at ??
    (typeof record.created_at_ms === 'number' ? new Date(record.created_at_ms).toISOString() : null)
  const startedAt =
    typeof record.last_start?.at_ms === 'number'
      ? new Date(record.last_start.at_ms).toISOString()
      : null
  const templateRef =
    record.fork_origin?.source_compute_ref && record.fork_origin?.checkpoint_id
      ? `${record.fork_origin.source_compute_ref}:${record.fork_origin.checkpoint_id}`
      : (record.config?.image_url ?? null)

  const ports: PortMapping[] = []
  if (status === 'running' && record.services) {
    for (const [svcName, svc] of Object.entries(record.services)) {
      const port = svc.endpoint?.port
      if (typeof port !== 'number') continue
      const targetUrl = svc.public_url ?? (svcName === 'http' ? record.url : undefined)
      if (!targetUrl) continue
      try {
        const parsed = new URL(targetUrl)
        ports.push({
          sandboxPort: port,
          host: parsed.hostname,
          port: parsed.port
            ? Number.parseInt(parsed.port, 10)
            : parsed.protocol === 'https:'
              ? 443
              : 80,
        })
      } catch (_error) {
        // Ignore unparseable service URL when collecting descriptor ports.
      }
    }
  }

  return {
    id: record.name,
    projectId,
    status,
    labels,
    createdAt,
    startedAt,
    templateRef,
    volumeName: null,
    ports,
  }
}

/** Maps a legacy `SandboxResources` onto Sprites 2 `config` fields. */
function resourcesToV2Config(resources: Partial<SandboxResources>): SpriteV2Config {
  const cfg: SpriteV2Config = {}
  if (resources.cpu !== undefined) {
    cfg.max_cpus = Math.max(1, Math.min(16, Math.round(resources.cpu)))
  }
  if (resources.memoryMB !== undefined) {
    cfg.max_ram_gb = Number((resources.memoryMB / 1024).toFixed(4))
  }
  if (resources.diskMB !== undefined) {
    cfg.max_disk_gb = Math.max(1, Math.ceil(resources.diskMB / 1024))
  }
  return cfg
}

/** Maps core `SandboxConfig.restartPolicy` onto Sprites 2's service restart policy. */
function mapRestartPolicy(
  policy: SandboxConfig['restartPolicy'],
): 'always' | 'on-failure' | 'never' {
  switch (policy) {
    case 'always':
      return 'always'
    case 'on-failure':
      return 'on-failure'
    default:
      return 'never'
  }
}

/**
 * Builds the `Sandbox` facade over one Sprites 2 microVM using {@link SpritesV2Client}.
 */
function buildV2Sandbox(
  client: SpritesV2Client,
  initialRecord: SpriteV2Record,
  onUnsupportedFileWatch?: () => void,
): Sandbox {
  let record = initialRecord
  const name = record.name
  const baseUrl = record.url ?? ''
  // Lazily resolved default non-root uid:gid (e.g. "1001:1001" for the Sprites base image).
  let defaultOwnerPromise: Promise<string | null> | null = null

  const resolveDefaultOwner = (): Promise<string | null> => {
    if (!defaultOwnerPromise) {
      defaultOwnerPromise = client
        .exec(name, {
          argv: ['/bin/sh', '-c', 'printf %s:%s "$(id -u)" "$(id -g)"'],
          timeout_ms: 10_000,
        })
        .then((res) => {
          const owner = res.stdout.trim()
          if (res.exitCode !== 0 || !/^\d+:\d+$/.test(owner) || owner === '0:0') return null
          return owner
        })
        .catch((_error) => {
          // Best-effort owner probe; falls back to leaving default file ownership intact.
          return null
        })
    }
    return defaultOwnerPromise
  }

  /**
   * Writes raw bytes to `path`, preserving default-user ownership for non-system paths
   * (Sprites 2 `PUT /fs/write` writes as root:root).
   */
  const writeBytesImpl = async (path: string, bytes: Uint8Array): Promise<void> => {
    const normalizedPath = posixPath.normalize(path)
    const isSystemPath = SYSTEM_DIR_RE.test(normalizedPath)

    // Small non-system files: single default-user exec avoids root ownership AND extra round trips.
    if (!isSystemPath && bytes.byteLength <= INLINE_EXEC_WRITE_MAX_BYTES) {
      const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
      const res = await client.exec(name, {
        argv: [
          '/bin/sh',
          '-c',
          'mkdir -p -- "$(dirname -- "$1")" && printf %s "$2" | base64 -d > "$1"',
          '_',
          path,
          b64,
        ],
        timeout_ms: 30_000,
      })
      if (res.exitCode === 0) return
      // Fall through to root PUT /fs/write if the parent directory is root-owned.
    }

    // Before writing through the root filesystem API, create missing intermediate parent
    // directories as the default user so newly created directories under writable paths
    // (such as /workspace/... or /tmp/mol-fetch-...) inherit default-user ownership and
    // normal umask permissions, without ever chowning /, /tmp, or pre-existing root dirs.
    const parentDir = posixPath.dirname(normalizedPath)
    if (
      !isSystemPath &&
      parentDir &&
      parentDir !== '/' &&
      parentDir !== '.' &&
      parentDir !== '/tmp' &&
      !SYSTEM_DIR_RE.test(parentDir)
    ) {
      await client
        .exec(name, {
          argv: ['mkdir', '-p', '--', parentDir],
          timeout_ms: 10_000,
        })
        .catch((_error) => {
          // Best-effort default-user parent creation; PUT /fs/write still handles root-writable paths.
        })
    }

    if (bytes.byteLength <= SPRITES_FS_WRITE_MAX_BYTES) {
      await client.writeFile(name, path, bytes, { mkdirParents: true })
    } else {
      // Chunked upload for payloads > 16 MiB.
      const prefix = `/tmp/mol-write-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const parts: string[] = []
      try {
        for (
          let offset = 0, idx = 0;
          offset < bytes.byteLength;
          offset += FS_WRITE_CHUNK_BYTES, idx++
        ) {
          const partPath = `${prefix}.part.${idx}`
          const slice = bytes.subarray(
            offset,
            Math.min(offset + FS_WRITE_CHUNK_BYTES, bytes.byteLength),
          )
          await client.writeFile(name, partPath, slice, { mkdirParents: true })
          parts.push(partPath)
        }
        const assembleRes = await client.exec(name, {
          argv: [
            '/bin/sh',
            '-c',
            'dest="$1"; shift; mkdir -p -- "$(dirname -- "$dest")" && cat -- "$@" > "$dest" && rm -f -- "$@"',
            '_',
            path,
            ...parts,
          ],
          user: 'root',
          timeout_ms: 120_000,
        })
        if (assembleRes.exitCode !== 0) {
          throw new Error(`Failed to assemble uploaded file ${path}: ${assembleRes.stderr.trim()}`)
        }
      } catch (error) {
        if (parts.length > 0) {
          await client
            .exec(name, { argv: ['rm', '-f', '--', ...parts], user: 'root', timeout_ms: 15_000 })
            .catch((_error) => {
              // Best-effort cleanup of temp chunk files after an upload failure.
            })
        }
        throw error
      }
    }

    if (!isSystemPath) {
      const owner = await resolveDefaultOwner()
      if (owner) {
        await client
          .exec(name, {
            argv: ['chown', '-h', owner, '--', path],
            user: 'root',
            timeout_ms: 10_000,
          })
          .catch((_error) => {
            // Best-effort ownership restore; file bytes were already written.
          })
      }
    }
  }

  const readBytesImpl = async (path: string): Promise<Uint8Array> => {
    const res = await client.execBytes(name, {
      argv: ['cat', '--', path],
      timeout_ms: 60_000,
    })
    if (res.exitCode !== 0) {
      const stderr = res.stderr.trim()
      if (/no such file/i.test(stderr)) {
        const enoent = new Error(`ENOENT: no such file: ${path}`) as Error & {
          code?: string
          statusCode?: number
        }
        enoent.code = 'ENOENT'
        enoent.statusCode = 404
        throw enoent
      }
      if (/permission denied/i.test(stderr)) {
        // Fallback as root in case the file was written by root (e.g. /etc/mol/env).
        const rootRes = await client.execBytes(name, {
          argv: ['cat', '--', path],
          user: 'root',
          timeout_ms: 60_000,
        })
        if (rootRes.exitCode === 0) return rootRes.stdout
        throw new Error(`Reading ${path} failed: ${rootRes.stderr.trim() || stderr}`)
      }
      throw new Error(`Reading ${path} failed (exit ${res.exitCode}): ${stderr}`)
    }
    return res.stdout
  }

  const exportFilesImpl = async (path: string): Promise<AsyncIterable<Uint8Array>> => {
    const normalized = posixPath.normalize(path).replace(/\/+$/, '')
    if (!normalized || normalized === '/' || !normalized.startsWith('/')) {
      throw new Error(
        `exportFiles requires an absolute directory below "/": got ${JSON.stringify(path)}`,
      )
    }
    const parent = posixPath.dirname(normalized)
    const base = posixPath.basename(normalized)
    // Verify the path exists before returning the stream so missing paths fail eagerly.
    const check = await client.exec(name, {
      argv: [
        '/bin/sh',
        '-c',
        '[ -e "$1" ] || { printf "ENOENT: %s\\n" "$1" >&2; exit 2; }',
        '_',
        normalized,
      ],
      timeout_ms: 15_000,
    })
    if (check.exitCode !== 0) {
      const msg = check.stderr.trim() || `ENOENT: no such path: ${normalized}`
      const err = new Error(msg) as Error & { code?: string; statusCode?: number }
      if (/\bENOENT\b/i.test(msg)) {
        err.code = 'ENOENT'
        err.statusCode = 404
      }
      throw err
    }
    return client.execStreamBytes(name, {
      argv: ['tar', '-C', parent, '-cf', '-', base],
      timeout_ms: 300_000,
    })
  }

  const stageTempScript = async (
    prefix: string,
    script: string,
    opts?: { writableByDefaultUser?: boolean },
  ): Promise<string> => {
    const tmpPath = `/tmp/.mol-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.sh`
    const bytes = new TextEncoder().encode(script)
    if (!opts?.writableByDefaultUser && bytes.byteLength <= SPRITES_FS_WRITE_MAX_BYTES) {
      await client.writeFile(name, tmpPath, bytes, { mkdirParents: true, mode: '0644' })
    } else {
      await writeBytesImpl(tmpPath, bytes)
    }
    return tmpPath
  }

  const cleanupTempScript = async (tmpPath: string): Promise<void> => {
    await client
      .exec(name, {
        argv: ['rm', '-f', '--', tmpPath],
        user: 'root',
        timeout_ms: 10_000,
      })
      .catch((_error) => {
        // Best-effort cleanup of temp script in /tmp.
      })
  }

  const sandbox: Sandbox = {
    id: name,
    status: mapSpriteStatus(record.status),
    previewUrl: baseUrl,

    start: async (): Promise<void> => {
      try {
        await client.startSprite(name)
      } catch (error) {
        if (!(error instanceof SpritesApiError && error.code === 'already_running')) throw error
      }
      sandbox.status = 'running'
    },

    stop: async (): Promise<void> => {
      await client.stopSprite(name, { cold: true })
      sandbox.status = 'stopped'
    },

    sleep: async (): Promise<void> => {
      const res = await client.suspendSprite(name)
      sandbox.status = mapSpriteStatus(res.status)
    },

    wake: async (): Promise<void> => {
      try {
        await client.startSprite(name)
      } catch (error) {
        if (!(error instanceof SpritesApiError && error.code === 'already_running')) throw error
      }
      sandbox.status = 'running'
    },

    hibernate: async (): Promise<HibernationOutcome> => {
      const res = await client.suspendSprite(name)
      sandbox.status = mapSpriteStatus(res.status)
      const preserved = res.status === 'suspended'
      return {
        processesPreserved: preserved,
        mechanism: preserved ? 'suspend' : res.status || 'warm_stop',
        ...(res.reason ? { detail: res.reason } : {}),
      }
    },

    resume: async (): Promise<HibernationOutcome> => {
      const before = await client.getSprite(name)
      record = before
      if ((before.status ?? '').toLowerCase() === 'running') {
        sandbox.status = 'running'
        return { processesPreserved: true, mechanism: 'already-running' }
      }
      const res = await client.startSprite(name)
      sandbox.status = 'running'
      return {
        processesPreserved: res.resumed,
        mechanism: res.resumed ? 'suspend' : (res.from ?? before.status ?? 'cold'),
      }
    },

    exec: async (command: string, opts?: ExecOptions): Promise<ExecResult> => {
      const execOpts = {
        ...(opts?.cwd ? { dir: opts.cwd } : {}),
        ...(opts?.env ? { env: opts.env } : {}),
        ...(opts?.timeout !== undefined ? { timeout_ms: opts.timeout } : {}),
        stream: true,
      }
      let result
      if (Buffer.byteLength(command, 'utf8') <= SPRITES_EXEC_MAX_ARG_BYTES) {
        result = await client.exec(name, {
          argv: ['/bin/sh', '-c', command],
          ...execOpts,
        })
      } else {
        const tmpScript = await stageTempScript('exec', command)
        try {
          result = await client.exec(name, {
            argv: ['/bin/sh', tmpScript],
            ...execOpts,
          })
        } finally {
          await cleanupTempScript(tmpScript)
        }
      }
      sandbox.status = 'running'
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      }
    },

    spawn: async (command: string, opts?: SpawnOptions): Promise<SpawnHandle> => {
      if (Buffer.byteLength(command, 'utf8') <= SPRITES_EXEC_MAX_ARG_BYTES) {
        const handle = await client.spawn(name, command, opts)
        sandbox.status = 'running'
        return handle
      }
      const tmpScript = await stageTempScript('spawn', command, { writableByDefaultUser: true })
      try {
        // Open the staged script on fd 3 and unlink it immediately inside the
        // spawned shell instead of calling POST /exec on handle.onClose: on
        // Sprites 2 an exec wakes a suspended sprite (so suspending a sprite
        // with a live PTY would immediately resume it), and failed post-close
        // cleanups leak /tmp/.mol-spawn-*.sh files.
        const quoted = shellQuote(tmpScript)
        const handle = await client.spawn(
          name,
          `exec 3<${quoted} && rm -f -- ${quoted} 2>/dev/null; exec /bin/sh /proc/self/fd/3`,
          opts,
        )
        sandbox.status = 'running'
        return handle
      } catch (error) {
        await cleanupTempScript(tmpScript)
        throw error
      }
    },

    readFile: async (path: string): Promise<string> => {
      const bytes = await readBytesImpl(path)
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
    },

    readFileBytes: readBytesImpl,

    writeFile: async (path: string, content: string): Promise<void> => {
      await writeBytesImpl(path, new TextEncoder().encode(content))
    },

    writeFileBytes: writeBytesImpl,

    readDir: async (path: string): Promise<DirEntry[]> => {
      const res = await client.execBytes(name, {
        argv: ['/bin/sh', '-c', READ_DIR_SCRIPT, '_', path],
        timeout_ms: 30_000,
      })
      if (res.exitCode !== 0) {
        const stderr = res.stderr.trim()
        throw new Error(stderr || `Failed to read directory ${path} (exit ${res.exitCode})`)
      }
      return parseReadDirOutput(res.stdout)
    },

    deleteFile: async (path: string): Promise<void> => {
      const res = await client.exec(name, {
        argv: ['rm', '-rf', '--', path],
        timeout_ms: 30_000,
      })
      if (res.exitCode !== 0) {
        if (/permission denied/i.test(res.stderr)) {
          const rootRes = await client.exec(name, {
            argv: ['rm', '-rf', '--', path],
            user: 'root',
            timeout_ms: 30_000,
          })
          if (rootRes.exitCode === 0) return
          throw new Error(`Deleting ${path} failed: ${rootRes.stderr.trim()}`)
        }
        throw new Error(`Deleting ${path} failed (exit ${res.exitCode}): ${res.stderr.trim()}`)
      }
    },

    exportFiles: exportFilesImpl,

    importFiles: async (path: string, archive: AsyncIterable<Uint8Array>): Promise<void> => {
      const chunks: Uint8Array[] = []
      for await (const chunk of archive) chunks.push(chunk)
      const data = Buffer.concat(chunks)
      const tmpBase = `/tmp/mol-import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const uploadedPaths: string[] = []
      try {
        if (data.byteLength <= SPRITES_FS_WRITE_MAX_BYTES) {
          const tmp = `${tmpBase}.tar`
          await client.writeFile(name, tmp, data, { mkdirParents: true })
          uploadedPaths.push(tmp)
        } else {
          for (
            let offset = 0, idx = 0;
            offset < data.byteLength;
            offset += FS_WRITE_CHUNK_BYTES, idx++
          ) {
            const part = `${tmpBase}.part.${idx}`
            await client.writeFile(
              name,
              part,
              data.subarray(offset, Math.min(offset + FS_WRITE_CHUNK_BYTES, data.byteLength)),
              { mkdirParents: true },
            )
            uploadedPaths.push(part)
          }
        }

        const quotedPath = shellQuote(path)
        const quotedParts = uploadedPaths.map(shellQuote).join(' ')
        // Hardened extraction: never restore ownership or setuid/setgid/permission bits
        // from caller-authored archives.
        const extractCmd =
          uploadedPaths.length === 1
            ? `mkdir -p -- ${quotedPath} && tar -xf ${quotedParts} -C ${quotedPath} --no-same-owner --no-same-permissions`
            : `mkdir -p -- ${quotedPath} && cat -- ${quotedParts} | tar -xf - -C ${quotedPath} --no-same-owner --no-same-permissions`

        let result
        if (Buffer.byteLength(extractCmd, 'utf8') <= SPRITES_EXEC_MAX_ARG_BYTES) {
          result = await client.exec(name, {
            argv: ['/bin/sh', '-c', extractCmd],
            timeout_ms: IMPORT_EXTRACT_TIMEOUT_MS,
          })
        } else {
          const tmpScript = await stageTempScript('import', extractCmd)
          try {
            result = await client.exec(name, {
              argv: ['/bin/sh', tmpScript],
              timeout_ms: IMPORT_EXTRACT_TIMEOUT_MS,
            })
          } finally {
            await cleanupTempScript(tmpScript)
          }
        }
        if (result.exitCode !== 0) {
          throw new Error(
            t(
              'codeSandbox.sprites.error.importExtract',
              { error: result.stderr },
              {
                defaultValue: 'Extracting the imported archive failed: {{error}}',
              },
            ),
          )
        }
      } finally {
        if (uploadedPaths.length > 0) {
          await client
            .exec(name, {
              argv: ['rm', '-f', '--', ...uploadedPaths],
              user: 'root',
              timeout_ms: 15_000,
            })
            .catch((_error) => {
              // Best-effort cleanup of temp archive chunks in /tmp.
            })
        }
      }
    },

    getPreviewUrl: (port?: number): string => {
      if (port !== undefined && record.services) {
        for (const [svcName, svc] of Object.entries(record.services)) {
          if (svc.endpoint?.port === port && (svc.endpoint.protocol ?? 'http') === 'http') {
            if (svcName === 'http' && baseUrl) return baseUrl
            if (svc.public_url) return svc.public_url
          }
        }
      }
      return baseUrl
    },

    onFileChange: (_cb): (() => void) => {
      onUnsupportedFileWatch?.()
      return () => {}
    },

    setResources: async (resources: Partial<SandboxResources>): Promise<void> => {
      const configUpdate = resourcesToV2Config(resources)
      if (Object.keys(configUpdate).length === 0) return
      record = await client.updateSprite(name, { config: configUpdate })
    },

    setIdleAction: async (action: SandboxIdleAction): Promise<void> => {
      const desired = toSpritesAutoIdle(action)
      const current = await client.getSprite(name)
      record = current
      if (normalizeAutoIdle(current.config?.auto_idle) === normalizeAutoIdle(desired)) {
        return
      }
      record = await client.updateSprite(name, { config: { auto_idle: desired } })
    },
  }

  return sandbox
}

/**
 * Builds the legacy Sprites 1 `Sandbox` facade over an injected {@link SpriteLike}.
 * Preserved verbatim for backwards compatibility with existing tests and parity harnesses.
 */
function buildLegacySandbox(
  sprite: SpriteLike,
  status: Sandbox['status'],
  onUnsupportedFileWatch?: () => void,
): Sandbox {
  const url = sprite.url ?? ''
  const sandbox: Sandbox = {
    id: sprite.name,
    status,
    previewUrl: url,

    start: async () => {},
    stop: async () => {},
    sleep: async () => {},
    wake: async () => {},

    exec: async (command: string, opts?: ExecOptions): Promise<ExecResult> => {
      try {
        const result = await sprite.execFile('sh', ['-c', command], {
          cwd: opts?.cwd,
          env: opts?.env,
          timeout: opts?.timeout,
        })
        return toExecResult(result)
      } catch (error) {
        const withResult = error as { result?: SpriteExecResultLike }
        if (withResult?.result) return toExecResult(withResult.result)
        throw error
      }
    },

    readFile: async (path: string): Promise<string> => {
      return await sprite.filesystem('/').readFile(path, 'utf8')
    },

    writeFile: async (path: string, content: string): Promise<void> => {
      await sprite.filesystem('/').writeFile(path, content)
    },

    readDir: async (path: string): Promise<DirEntry[]> => {
      const entries = await sprite.filesystem('/').readdir(path, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? ('directory' as const) : ('file' as const),
      }))
    },

    deleteFile: async (path: string): Promise<void> => {
      await sprite.filesystem('/').rm(path)
    },

    importFiles: async (path: string, archive: AsyncIterable<Uint8Array>): Promise<void> => {
      const chunks: Uint8Array[] = []
      for await (const chunk of archive) chunks.push(chunk)
      const tmp = `/tmp/mol-import-${Date.now().toString(36)}.tar`
      await sprite.filesystem('/').writeFile(tmp, Buffer.concat(chunks))
      const quotedPath = shellQuote(path)
      const quotedTmp = shellQuote(tmp)
      const result = await sprite
        .execFile(
          'sh',
          [
            '-c',
            `mkdir -p ${quotedPath} && tar -xf ${quotedTmp} -C ${quotedPath} --no-same-owner --no-same-permissions && rm -f ${quotedTmp}`,
          ],
          { timeout: IMPORT_EXTRACT_TIMEOUT_MS },
        )
        .catch((error: { result?: SpriteExecResultLike }) => {
          if (error?.result) return error.result
          throw error
        })
      if ((result.exitCode ?? 0) !== 0) {
        throw new Error(
          t(
            'codeSandbox.sprites.error.importExtract',
            { error: String(result.stderr ?? '') },
            {
              defaultValue: 'Extracting the imported archive failed: {{error}}',
            },
          ),
        )
      }
    },

    getPreviewUrl: (_port?: number): string => url,

    onFileChange: (_cb): (() => void) => {
      onUnsupportedFileWatch?.()
      return () => {}
    },

    setResources: async (resources: Partial<SandboxResources>): Promise<void> => {
      if (resources.cpu !== undefined || resources.diskMB !== undefined) {
        throw new Error(
          t('codeSandbox.sprites.error.resourcesUnsupported', undefined, {
            defaultValue:
              'Sprites resource policy can only change the memory ceiling; cpu/disk are fixed.',
          }),
        )
      }
      if (resources.memoryMB !== undefined) {
        await sprite.updateResourcesPolicy({ memory: { limitMB: resources.memoryMB } })
      }
    },
  }
  return sandbox
}

/**
 * Fly Sprites 2 implementation of the sandbox provider.
 */
export class SpritesSandboxProvider implements SandboxProvider {
  readonly name = 'sprites'
  readonly hostingCapabilities: Readonly<ProductionHostingCapabilities> = {
    longLived: true,
    routable: true,
  }
  readonly defaultIdleAction: SandboxIdleAction

  private readonly config: SpritesConfig
  private readonly v2Client?: SpritesV2Client
  private readonly legacyClient?: SpritesClientLike
  private readonly prefix: string
  private readonly templatePrefix: string
  private warnedNoFileWatch = false

  /** Logs a one-time warning when a caller registers `onFileChange` on a sprite sandbox. */
  private warnNoFileWatch(): void {
    if (this.warnedNoFileWatch) return
    this.warnedNoFileWatch = true
    logger.warn(
      'onFileChange is not supported by the Fly Sprites sandbox provider — the callback will never fire; poll with readDir/readFile if you need change detection.',
    )
  }

  /**
   * Creates the provider.
   *
   * @param config - Provider configuration.
   * @param client - Optional client override (a {@link SpritesV2Client} or legacy {@link SpritesClientLike} for tests).
   */
  constructor(config: SpritesConfig = {}, client?: SpritesV2Client | SpritesClientLike) {
    this.config = config
    this.prefix = config.namePrefix ?? DEFAULT_NAME_PREFIX
    this.templatePrefix = config.templatePrefix ?? `${this.prefix}tpl-`
    this.defaultIdleAction = config.defaultIdleAction ?? 'suspend'

    if (client instanceof SpritesV2Client) {
      this.v2Client = client
    } else if (client) {
      this.legacyClient = client
    } else {
      const token = config.token ?? process.env.SPRITE_TOKEN ?? process.env.SPRITES_TOKEN
      if (!token) {
        throw new Error(
          t('codeSandbox.sprites.error.noToken', undefined, {
            defaultValue: 'Sprites provider needs a token: set SPRITE_TOKEN or pass config.token.',
          }),
        )
      }
      this.v2Client = new SpritesV2Client({
        token,
        baseUrl: config.baseUrl ?? process.env.SPRITES_API_URL ?? DEFAULT_SPRITES_BASE_URL,
        apiVersion: config.apiVersion,
        timeoutMs: config.requestTimeoutMs ?? 30_000,
        fetch: config.fetch,
        WebSocket: config.WebSocket,
      })
    }
  }

  /** Exposes the underlying Sprites 2 HTTP client when running in native Sprites 2 mode. */
  get client(): SpritesV2Client | undefined {
    return this.v2Client
  }

  /** Checks whether a sprite name belongs to this provider's internal template store. */
  private isTemplateSprite(name: string): boolean {
    return name.startsWith(this.templatePrefix)
  }

  /** Lists all sprites under a prefix from Sprites 2 with full pagination. */
  private async listAllV2Records(prefix: string): Promise<SpriteV2Record[]> {
    const client = this.v2Client!
    const records: SpriteV2Record[] = []
    let continuationToken: string | undefined
    do {
      const page = await client.listSprites({
        prefix,
        maxResults: 500,
        continuationToken,
      })
      records.push(...(page.sprites ?? []))
      continuationToken = page.has_more ? (page.next_continuation_token ?? undefined) : undefined
    } while (continuationToken)
    return records
  }

  /** Waits for a deleting sprite name to return 404 before recreating it. */
  private async waitForDeletionToClear(name: string): Promise<void> {
    const client = this.v2Client!
    const deadline = Date.now() + DELETE_SETTLE_TIMEOUT_MS
    while (Date.now() < deadline) {
      try {
        await client.getSprite(name)
      } catch (error) {
        if (isNotFound(error)) return
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, DELETE_SETTLE_POLL_MS))
    }
  }

  /**
   * Creates (or adopts) a Sprites 2 microVM for a project, or forks from a
   * committed template checkpoint when `config.templateId` is specified.
   *
   * @param config - The sandbox configuration.
   * @returns The sandbox facade.
   */
  async create(config: SandboxConfig): Promise<Sandbox> {
    if (this.legacyClient) {
      return this.createLegacy(config)
    }

    const client = this.v2Client!
    assertEnvNames(config.env ?? {})
    assertEnvNames(config.selfDeliveredEnv ?? {})

    const name = spriteNameFor(this.prefix, config.projectId)
    const holderNameForFork = config.templateId
      ? templateSpriteNameFor(this.templatePrefix, config.templateId)
      : undefined
    const labelMap: Record<string, string> = {
      ...(config.labels ?? {}),
      'mol-project': config.projectId,
      ...(holderNameForFork ? { 'mol-template-source': holderNameForFork } : {}),
    }
    const labels = encodeSpriteLabels(labelMap)
    const urlAuth = this.config.urlAuth ?? 'public'

    let record: SpriteV2Record
    if (config.templateId && holderNameForFork) {
      const holderName = holderNameForFork
      try {
        const holder = await client.getSprite(holderName)
        if ((holder.status ?? '').toLowerCase() === 'deleting') {
          throw new SpritesApiError(`Template holder "${holderName}" is deleting`, {
            statusCode: 404,
            code: 'not_found',
          })
        }
      } catch (error) {
        if (isNotFound(error)) {
          throw new Error(
            t(
              'codeSandbox.flyio.error.templateMissing',
              { templateId: config.templateId },
              {
                defaultValue:
                  'Cannot create a sandbox from template "{{templateId}}": it does not exist. Commit it first with commitTemplate().',
              },
            ),
            { cause: error },
          )
        }
        throw error
      }

      record = await this.forkWithRetry(holderName, name, urlAuth, labels)

      // Apply caller resource ceilings and idle policy onto the forked sprite.
      // Always set `auto_idle` (falling back to `this.defaultIdleAction`) so
      // forks never inherit a template holder's `auto_idle: 'warm'` policy,
      // which powers off idle VMs instead of memory-suspending them.
      const v2Config: SpriteV2Config = {
        ...(config.resources ? resourcesToV2Config(config.resources) : {}),
        auto_idle: toSpritesAutoIdle(config.idleAction ?? this.defaultIdleAction),
        ...(this.config.idleTimeoutMs !== undefined
          ? { idle_timeout_ms: this.config.idleTimeoutMs }
          : {}),
      }
      if (Object.keys(v2Config).length > 0) {
        record = await client.updateSprite(name, { config: v2Config })
      }
      if (config.command) {
        await this.applyMainCommandService(name, config)
      }
      // Forked sprites begin in `stopped` state; wake so the returned handle is ready.
      if ((record.status ?? '').toLowerCase() !== 'running') {
        await client.startSprite(name)
        record = { ...record, status: 'running' }
      }
    } else {
      const imageUrl = config.image ?? this.config.defaultImage
      const v2Config: SpriteV2Config = {
        ...(imageUrl ? { image_url: imageUrl } : {}),
        ...(this.config.imageAuth ? { image_auth: this.config.imageAuth } : {}),
        ...(this.config.init ? { init: this.config.init } : {}),
        ...(this.config.ephemeralDisk !== undefined
          ? { ephemeral_disk: this.config.ephemeralDisk }
          : {}),
        auto_idle: toSpritesAutoIdle(config.idleAction ?? this.defaultIdleAction),
        ...(this.config.idleTimeoutMs !== undefined
          ? { idle_timeout_ms: this.config.idleTimeoutMs }
          : {}),
        ...(config.resources ? resourcesToV2Config(config.resources) : {}),
      }

      const services: Record<string, SpriteV2ServiceDefinition> | undefined = config.command
        ? this.buildMainCommandServices(config)
        : undefined

      record = await this.createWithRetry({
        name,
        labels,
        url_settings: { auth: urlAuth },
        config: v2Config,
        ...(services ? { services } : {}),
      })
    }

    await this.applyV2CreationPolicies(name, config.env ?? {})

    return buildV2Sandbox(client, record, () => this.warnNoFileWatch())
  }

  /** Builds a Sprites 2 service map when `SandboxConfig.command` is requested. */
  private buildMainCommandServices(
    config: SandboxConfig,
  ): Record<string, SpriteV2ServiceDefinition> {
    const port = config.publishPorts?.[0]
    const serviceName = port !== undefined ? 'http' : 'main'
    return {
      [serviceName]: {
        process: { argv: config.command! },
        ...(port !== undefined ? { endpoint: { port, protocol: 'http' } } : {}),
        restart: mapRestartPolicy(config.restartPolicy),
        desired_state: 'running',
      },
    }
  }

  /** Installs `SandboxConfig.command` onto an existing/forked Sprite. */
  private async applyMainCommandService(name: string, config: SandboxConfig): Promise<void> {
    const services = this.buildMainCommandServices(config)
    for (const [svcName, def] of Object.entries(services)) {
      await this.v2Client!.putService(name, svcName, def)
    }
  }

  /** Creates a Sprite, retrying briefly on `name_being_deleted` and adopting on `already_exists`. */
  private async createWithRetry(
    req: Parameters<SpritesV2Client['createSprite']>[0],
  ): Promise<SpriteV2Record> {
    const client = this.v2Client!
    const deadline = Date.now() + DELETE_SETTLE_TIMEOUT_MS
    for (;;) {
      try {
        return await client.createSprite(req)
      } catch (error) {
        if (isNameBeingDeleted(error) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, DELETE_SETTLE_POLL_MS))
          continue
        }
        if (isAlreadyExists(error)) {
          logger.info('Adopting existing sprite', { name: req.name })
          return await client.getSprite(req.name)
        }
        throw error
      }
    }
  }

  /** Forks a template checkpoint into `name`, retrying briefly on `name_being_deleted` or `fork_source_busy`. */
  private async forkWithRetry(
    holderName: string,
    name: string,
    urlAuth: 'public' | 'sprite',
    labels: string[],
  ): Promise<SpriteV2Record> {
    const client = this.v2Client!
    const deadline = Date.now() + DELETE_SETTLE_TIMEOUT_MS
    for (;;) {
      try {
        return await client.forkSprite(holderName, {
          id: TEMPLATE_CHECKPOINT_ID,
          new_sprite_name: name,
          ...(labels.length > 0 ? { labels } : {}),
          url_settings: { auth: urlAuth },
          ...(this.config.ephemeralDisk !== undefined
            ? { ephemeral_disk: this.config.ephemeralDisk }
            : {}),
        })
      } catch (error) {
        const retryable =
          isNameBeingDeleted(error) ||
          (error instanceof SpritesApiError && error.code === 'fork_source_busy')
        if (retryable && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, DELETE_SETTLE_POLL_MS))
          continue
        }
        if (isAlreadyExists(error)) {
          logger.info('Adopting existing sprite', { name })
          return await client.getSprite(name)
        }
        throw error
      }
    }
  }

  /** Writes `/etc/mol/env` (+ optional access-shim) and applies `defaultNetworkRules` on Sprites 2. */
  private async applyV2CreationPolicies(name: string, env: Record<string, string>): Promise<void> {
    const client = this.v2Client!
    const viteHosts = [SPRITES_URL_SUFFIX, ...(this.config.extraViteAllowedHosts ?? [])]
    const installShim = this.config.installAccessShim !== false
    const shimRequire = `--require ${SPRITES_ACCESS_SHIM_PATH}`
    const callerNodeOptions = (env.NODE_OPTIONS ?? '').trim()
    const nodeOptions = !installShim
      ? callerNodeOptions
      : callerNodeOptions.includes(SPRITES_ACCESS_SHIM_PATH)
        ? callerNodeOptions
        : [callerNodeOptions, shimRequire].filter(Boolean).join(' ')

    const platformEnv: Record<string, string> = {
      ...env,
      VITE_ALLOWED_HOSTS: viteHosts.join(','),
      ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
    }

    const content = renderPlatformEnv(platformEnv)
    const b64 = Buffer.from(content, 'utf-8').toString('base64')
    const writeScript = installShim
      ? `mkdir -p /etc/mol` +
        ` && printf %s '${Buffer.from(SPRITES_ACCESS_SHIM_SOURCE, 'utf-8').toString('base64')}' | base64 -d > ${SPRITES_ACCESS_SHIM_PATH}` +
        ` && printf %s '${b64}' | base64 -d > /etc/mol/env`
      : `mkdir -p /etc/mol && printf %s '${b64}' | base64 -d > /etc/mol/env`

    if (Buffer.byteLength(writeScript, 'utf8') <= SPRITES_EXEC_MAX_ARG_BYTES) {
      const result = await client.exec(name, {
        argv: ['/bin/sh', '-c', writeScript],
        user: 'root',
        timeout_ms: 30_000,
      })
      if (result.exitCode !== 0) {
        throw new Error(
          t(
            'codeSandbox.sprites.error.envWrite',
            { error: result.stderr },
            {
              defaultValue: 'Writing the /etc/mol platform files failed: {{error}}',
            },
          ),
        )
      }
    } else {
      if (installShim) {
        await client.writeFile(name, SPRITES_ACCESS_SHIM_PATH, SPRITES_ACCESS_SHIM_SOURCE, {
          mkdirParents: true,
          mode: '0644',
        })
      }
      await client.writeFile(name, '/etc/mol/env', content, {
        mkdirParents: true,
        mode: '0644',
      })
    }

    if (this.config.defaultNetworkRules?.length) {
      await client.updateNetworkPolicy(name, { rules: this.config.defaultNetworkRules })
    }
  }

  /** Legacy Sprites 1 creation path for injected {@link SpritesClientLike} doubles. */
  private async createLegacy(config: SandboxConfig): Promise<Sandbox> {
    const client = this.legacyClient!
    if (config.templateId) {
      throw new Error(
        t(
          'codeSandbox.sprites.error.templatesUnsupported',
          { templateId: config.templateId },
          {
            defaultValue:
              'Sprites cannot boot from template "{{templateId}}": checkpoints are per-sprite and cannot seed a new one. Warm the pool instead.',
          },
        ),
      )
    }
    assertEnvNames(config.env ?? {})
    const name = spriteNameFor(this.prefix, config.projectId)
    let sprite: SpriteLike
    try {
      sprite = await client.createSprite(name, {
        environment: config.env,
        urlSettings: { auth: this.config.urlAuth ?? 'public' },
        waitForCapacity: true,
        ...(config.resources
          ? {
              config: {
                cpus: config.resources.cpu,
                ramMB: config.resources.memoryMB,
                ...(config.resources.diskMB
                  ? { storageGB: Math.max(1, Math.ceil(config.resources.diskMB / 1024)) }
                  : {}),
              },
            }
          : {}),
      })
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
      logger.info('Adopting existing sprite', { name })
      sprite = await client.getSprite(name)
    }

    await this.applyLegacyCreationPolicies(sprite, config.env ?? {})

    return buildLegacySandbox(sprite, mapSpriteStatus(sprite.status ?? 'running'), () =>
      this.warnNoFileWatch(),
    )
  }

  /** Legacy creation policies for injected {@link SpritesClientLike} doubles. */
  private async applyLegacyCreationPolicies(
    sprite: SpriteLike,
    env: Record<string, string>,
  ): Promise<void> {
    const viteHosts = [SPRITES_URL_SUFFIX, ...(this.config.extraViteAllowedHosts ?? [])]
    const shimRequire = `--require ${SPRITES_ACCESS_SHIM_PATH}`
    const callerNodeOptions = (env.NODE_OPTIONS ?? '').trim()
    const nodeOptions = callerNodeOptions.includes(SPRITES_ACCESS_SHIM_PATH)
      ? callerNodeOptions
      : [callerNodeOptions, shimRequire].filter(Boolean).join(' ')
    const platformEnv = {
      ...env,
      VITE_ALLOWED_HOSTS: viteHosts.join(','),
      NODE_OPTIONS: nodeOptions,
    }
    const shimB64 = Buffer.from(SPRITES_ACCESS_SHIM_SOURCE, 'utf-8').toString('base64')
    const content = renderPlatformEnv(platformEnv)
    const b64 = Buffer.from(content, 'utf-8').toString('base64')
    const result = await sprite
      .execFile('sh', [
        '-c',
        `mkdir -p /etc/mol` +
          ` && printf %s '${shimB64}' | base64 -d > ${SPRITES_ACCESS_SHIM_PATH}` +
          ` && printf %s '${b64}' | base64 -d > /etc/mol/env`,
      ])
      .catch((error: { result?: SpriteExecResultLike }) => {
        if (error?.result) return error.result
        throw error
      })
    if ((result.exitCode ?? 0) !== 0) {
      throw new Error(
        t(
          'codeSandbox.sprites.error.envWrite',
          { error: String(result.stderr ?? '') },
          {
            defaultValue: 'Writing the /etc/mol platform files failed: {{error}}',
          },
        ),
      )
    }

    if (this.config.defaultNetworkRules?.length) {
      await sprite.updateNetworkPolicy({ rules: this.config.defaultNetworkRules })
    }
  }

  /**
   * Looks up one sandbox by id (= sprite name) passively.
   *
   * @param id - The sprite name.
   * @returns The facade, or `null` when no such sprite exists.
   */
  async get(id: string): Promise<Sandbox | null> {
    if (this.legacyClient) {
      try {
        const sprite = await this.legacyClient.getSprite(id)
        return buildLegacySandbox(sprite, mapSpriteStatus(sprite.status), () =>
          this.warnNoFileWatch(),
        )
      } catch (error) {
        if (isNotFound(error)) return null
        throw error
      }
    }
    try {
      const record = await this.v2Client!.getSprite(id)
      return buildV2Sandbox(this.v2Client!, record, () => this.warnNoFileWatch())
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * Passive read-only file/archive handle when the sprite is already running.
   * Returns `null` when missing or not running (never wakes a sleeping/stopped sprite).
   */
  async readOnly(id: string): Promise<Pick<Sandbox, 'readFileBytes' | 'exportFiles'> | null> {
    if (!this.v2Client) return null
    try {
      const record = await this.v2Client.getSprite(id)
      if (mapSpriteStatus(record.status) !== 'running') return null
      const sbx = buildV2Sandbox(this.v2Client, record)
      return {
        readFileBytes: sbx.readFileBytes,
        exportFiles: sbx.exportFiles,
      }
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * Describes one existing sandbox passively without waking it.
   *
   * @param id - The sprite name.
   * @returns The descriptor, or `null` when absent.
   */
  async describe(id: string): Promise<SandboxDescriptor | null> {
    if (this.legacyClient) {
      try {
        const sprite = await this.legacyClient.getSprite(id)
        return {
          id: sprite.name,
          projectId: sprite.name.startsWith(this.prefix)
            ? sprite.name.slice(this.prefix.length) || null
            : null,
          status: mapSpriteStatus(sprite.status),
          labels: {},
          createdAt: null,
          startedAt: null,
          templateRef: null,
          volumeName: null,
          ports: [],
        }
      } catch (error) {
        if (isNotFound(error)) return null
        throw error
      }
    }
    try {
      const record = await this.v2Client!.getSprite(id)
      return toDescriptor(record, this.prefix)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * Finds existing sandboxes passively by label, status, and project id.
   * Excludes internal template-holder sprites.
   *
   * @param query - Optional narrowing criteria.
   * @returns Matching sandbox descriptors.
   */
  async find(query?: SandboxQuery): Promise<SandboxDescriptor[]> {
    if (this.legacyClient) {
      const handles = await this.list('')
      return handles
        .map((s) => ({
          id: s.id,
          projectId: s.id.startsWith(this.prefix) ? s.id.slice(this.prefix.length) || null : null,
          status: s.status,
          labels: {},
          createdAt: null,
          startedAt: null,
          templateRef: null,
          volumeName: null,
          ports: [],
        }))
        .filter((d) => {
          if (query?.statuses?.length && !query.statuses.includes(d.status)) return false
          if (query?.projectId && d.projectId !== query.projectId) return false
          if (query?.labels && Object.keys(query.labels).length > 0) return false
          return true
        })
    }

    const records = await this.listAllV2Records(this.prefix)
    const encodedFilter = query?.labels
      ? decodeSpriteLabels(encodeSpriteLabels(query.labels))
      : null
    const out: SandboxDescriptor[] = []
    for (const rec of records) {
      if (this.isTemplateSprite(rec.name)) continue
      const desc = toDescriptor(rec, this.prefix)
      if (query?.statuses?.length && !query.statuses.includes(desc.status)) continue
      if (query?.projectId) {
        const expectedEncoded = decodeSpriteLabels(
          encodeSpriteLabels({ 'mol-project': query.projectId }),
        )['mol-project']
        if (desc.projectId !== query.projectId && desc.projectId !== expectedEncoded) continue
      }
      if (encodedFilter) {
        const matches = Object.entries(encodedFilter).every(([k, v]) => desc.labels[k] === v)
        if (!matches) continue
      }
      out.push(desc)
    }
    return out
  }

  /**
   * Passively counts currently running sandboxes without waking sleeping sprites.
   * On Sprites 2, reads the organization-wide `running` count from `GET /v1/sprites`
   * because Sprites 2 enforces its concurrency limit organization-wide.
   */
  async countActive(): Promise<number> {
    if (this.legacyClient) {
      const list = await this.list('')
      return list.filter((s) => s.status === 'running').length
    }
    const page = await this.v2Client!.listSprites({ maxResults: 1 })
    const orgRunning = page.org?.running ?? page.running
    if (typeof orgRunning === 'number' && Number.isFinite(orgRunning)) {
      return orgRunning
    }
    const all = await this.listAllV2Records(this.prefix)
    return all.filter(
      (s) => !this.isTemplateSprite(s.name) && mapSpriteStatus(s.status) === 'running',
    ).length
  }

  /**
   * Reports organization-level Sprites 2 concurrency capacity passively.
   */
  async capacity(): Promise<SandboxCapacity> {
    if (!this.v2Client) {
      return {
        admits: null,
        detail: 'Legacy Sprites client does not expose organization concurrency limits.',
        headroom: {},
      }
    }
    const page = await this.v2Client.listSprites({ maxResults: 1 })
    const running = page.org?.running ?? page.running
    const limit = page.org?.running_limit ?? page.running_limit
    const orgName = page.org?.name ?? page.name ?? 'organization'
    if (typeof running === 'number' && typeof limit === 'number' && limit > 0) {
      return {
        admits: running < limit,
        detail: `Sprites 2 ${orgName}: ${running}/${limit} running sprites.`,
        headroom: {},
      }
    }
    return {
      admits: null,
      detail: `Sprites 2 ${orgName}: running limit unavailable.`,
      headroom: {},
    }
  }

  /**
   * Lists every provider-owned sandbox passively.
   *
   * @param _userId - Unused (ownership lives in the platform database).
   * @returns All sandboxes under this provider's prefix (excluding template holders).
   */
  async list(_userId: string): Promise<Sandbox[]> {
    if (this.legacyClient) {
      const out: Sandbox[] = []
      let continuationToken: string | undefined
      do {
        const page = await this.legacyClient.listSprites({
          prefix: this.prefix,
          maxResults: 50,
          continuationToken,
        })
        for (const info of page.sprites) {
          const sprite = this.legacyClient.sprite(info.name)
          out.push(
            buildLegacySandbox(sprite, mapSpriteStatus(info.status), () => this.warnNoFileWatch()),
          )
        }
        continuationToken = page.hasMore ? page.nextContinuationToken : undefined
      } while (continuationToken)
      return out
    }

    const records = await this.listAllV2Records(this.prefix)
    return records
      .filter((rec) => !this.isTemplateSprite(rec.name))
      .map((rec) => buildV2Sandbox(this.v2Client!, rec, () => this.warnNoFileWatch()))
  }

  /**
   * Destroys a sandbox. Removing a sprite that is already gone is a success.
   *
   * @param id - The sprite name.
   */
  async destroy(id: string): Promise<void> {
    try {
      if (this.legacyClient) {
        await this.legacyClient.deleteSprite(id)
      } else {
        await this.v2Client!.deleteSprite(id)
      }
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  /**
   * Captures a Sprites 2 sandbox's filesystem into a reusable cold template
   * backed by a dedicated template-holder sprite checkpoint (`POST /checkpoint`
   * + `POST /fork`). Deleting the source sandbox later never affects the template.
   */
  async commitTemplate(options: CommitTemplateOptions): Promise<SandboxTemplate> {
    if (!this.v2Client) {
      throw new Error(
        t(
          'codeSandbox.sprites.error.templatesUnsupported',
          { templateId: options.templateId },
          {
            defaultValue:
              'Sprites cannot boot from template "{{templateId}}": checkpoints are per-sprite and cannot seed a new one. Warm the pool instead.',
          },
        ),
      )
    }
    const client = this.v2Client
    const holderName = templateSpriteNameFor(this.templatePrefix, options.templateId)
    const tmpCheckpointId = `mol-src-${Date.now().toString(36)}`

    // 1. Snapshot the source sandbox.
    await client.createCheckpoint(options.sandboxId, {
      id: tmpCheckpointId,
      comment: `Temporary source checkpoint for template ${options.templateId}`.slice(0, 512),
    })

    try {
      // 2. Replace any prior template holder with the same templateId.
      try {
        await client.deleteSprite(holderName)
        await this.waitForDeletionToClear(holderName)
      } catch (error) {
        if (!isNotFound(error)) throw error
      }

      // 3. Fork into a cold, private template-holder sprite so source deletion is safe.
      const holder = await client.forkSprite(options.sandboxId, {
        id: tmpCheckpointId,
        new_sprite_name: holderName,
        url_settings: { auth: 'sprite' },
      })

      const holderLabels = encodeSpriteLabels({
        'mol-role': 'template',
        'mol-template': options.templateId,
      })
      await client.updateSprite(holderName, { labels: holderLabels }).catch((_error) => {
        // Template holder labels are advisory metadata; holder name prefix already classifies it.
      })

      // 4. Checkpoint the holder sprite at `tpl` with verbatim metadata in comment.
      const comment = JSON.stringify({
        id: options.templateId,
        ...(options.label ? { label: options.label } : {}),
      }).slice(0, 512)
      await client.createCheckpoint(holderName, {
        id: TEMPLATE_CHECKPOINT_ID,
        comment,
      })

      // Ensure the template holder stays cold ($0 compute, cold storage only).
      if ((holder.status ?? '').toLowerCase() === 'running') {
        await client.stopSprite(holderName, { cold: true }).catch((_error) => {
          // Best-effort cold stop; holder will also auto-idle if still running.
        })
      }

      return {
        id: options.templateId,
        ref: `${holderName}:${TEMPLATE_CHECKPOINT_ID}`,
        createdAt: new Date().toISOString(),
        sizeBytes: null,
        ...(options.label ? { label: options.label } : {}),
        inUse: false,
      }
    } finally {
      // 5. Clean up the temporary checkpoint on the source sandbox.
      await client.deleteCheckpoint(options.sandboxId, tmpCheckpointId).catch((_error) => {
        // Best-effort cleanup of the transient fork source checkpoint.
      })
    }
  }

  /** Returns the set of template-holder sprite names/refs currently referenced by live forks. */
  private async activeForkSources(): Promise<Set<string>> {
    const all = await this.listAllV2Records(this.prefix)
    const used = new Set<string>()
    for (const rec of all) {
      if (this.isTemplateSprite(rec.name)) continue
      if ((rec.status ?? '').toLowerCase() === 'deleting') continue
      const labelSource = decodeSpriteLabels(rec.labels)['mol-template-source']
      if (labelSource) used.add(labelSource)
      const srcRef = rec.fork_origin?.source_compute_ref
      if (!srcRef) continue
      used.add(srcRef)
      const slash = srcRef.lastIndexOf('/')
      if (slash >= 0) used.add(srcRef.slice(slash + 1))
    }
    return used
  }

  /** Looks up one committed Sprites 2 template passively. */
  async getTemplate(templateId: string): Promise<SandboxTemplate | null> {
    if (!this.v2Client) return null
    const client = this.v2Client
    const holderName = templateSpriteNameFor(this.templatePrefix, templateId)
    let holder: SpriteV2Record
    try {
      holder = await client.getSprite(holderName)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
    if ((holder.status ?? '').toLowerCase() === 'deleting') return null
    let checkpoints: SpriteV2Checkpoint[]
    try {
      checkpoints = await client.listCheckpoints(holderName)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
    const cp = checkpoints.find((c) => c.id === TEMPLATE_CHECKPOINT_ID)
    if (!cp) return null
    const meta = parseTemplateComment(cp.comment, templateId)
    const used = await this.activeForkSources()
    const inUse = used.has(holderName) || (holder.ref ? used.has(holder.ref) : false)
    return {
      id: meta.id,
      ref: `${holderName}:${TEMPLATE_CHECKPOINT_ID}`,
      createdAt: cp.create_time ?? holder.created_at ?? new Date().toISOString(),
      sizeBytes: null,
      ...(meta.label ? { label: meta.label } : {}),
      inUse,
    }
  }

  /** Lists all committed Sprites 2 templates, checking live forks for `inUse`. */
  async listTemplates(options?: ListTemplatesOptions): Promise<SandboxTemplate[]> {
    if (!this.v2Client) return []
    const client = this.v2Client
    const holders = await this.listAllV2Records(this.templatePrefix)
    const used = await this.activeForkSources()
    const out: SandboxTemplate[] = []
    for (const holder of holders) {
      if ((holder.status ?? '').toLowerCase() === 'deleting') continue
      const checkpoints = await client.listCheckpoints(holder.name).catch((_error) => {
        // Skip template holders whose checkpoint list cannot be read (e.g. mid-delete).
        return []
      })
      const cp = checkpoints.find((c) => c.id === TEMPLATE_CHECKPOINT_ID)
      if (!cp) continue
      const fallbackId = holder.name.slice(this.templatePrefix.length)
      const meta = parseTemplateComment(cp.comment, fallbackId)
      if (options?.idPrefix && !meta.id.startsWith(options.idPrefix)) continue
      const inUse = used.has(holder.name) || (holder.ref ? used.has(holder.ref) : false)
      out.push({
        id: meta.id,
        ref: `${holder.name}:${TEMPLATE_CHECKPOINT_ID}`,
        createdAt: cp.create_time ?? holder.created_at ?? new Date().toISOString(),
        sizeBytes: null,
        ...(meta.label ? { label: meta.label } : {}),
        inUse,
      })
    }
    return out
  }

  /** Deletes a committed Sprites 2 template after verifying no live fork still depends on it. */
  async removeTemplate(templateId: string): Promise<void> {
    if (!this.v2Client) return
    const client = this.v2Client
    const holderName = templateSpriteNameFor(this.templatePrefix, templateId)
    let holder: SpriteV2Record
    try {
      holder = await client.getSprite(holderName)
    } catch (error) {
      if (isNotFound(error)) return
      throw error
    }
    if ((holder.status ?? '').toLowerCase() === 'deleting') return
    const used = await this.activeForkSources()
    if (used.has(holderName) || (holder.ref ? used.has(holder.ref) : false)) {
      throw new Error(
        `Cannot remove template "${templateId}": one or more live sandboxes are forked from it.`,
      )
    }
    try {
      await client.deleteSprite(holderName)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  /**
   * OBSERVES whether sprite egress is filtered, with a throwaway sprite.
   *
   * Two-sided: an allowed target must connect AND a non-allowlisted canary
   * (`example.com`) must fail.
   *
   * @returns What was observed.
   */
  async verifyEgress(): Promise<EgressVerdict> {
    const probeName = `${this.prefix}egress-probe-${Date.now().toString(36)}`
    const allowRule = this.config.defaultNetworkRules?.find(
      (rule: PolicyRule) => rule.action === 'allow' && rule.domain,
    )
    const canary = 'example.com'

    if (this.legacyClient) {
      return this.verifyEgressLegacy(probeName, allowRule, canary)
    }

    const client = this.v2Client!
    let created = false
    try {
      await client.createSprite({
        name: probeName,
        url_settings: { auth: 'sprite' },
        config: { ephemeral_disk: true, max_cpus: 1, max_ram_gb: 1 },
      })
      created = true
      if (this.config.defaultNetworkRules?.length) {
        await client.updateNetworkPolicy(probeName, { rules: this.config.defaultNetworkRules })
      }
      const probe = async (host: string): Promise<boolean> => {
        const result = await client.exec(probeName, {
          argv: [
            '/bin/sh',
            '-c',
            `curl -sI --max-time ${EGRESS_PROBE_TIMEOUT_SECONDS} https://${host} > /dev/null && echo OK || echo BLOCKED`,
          ],
          timeout_ms: (EGRESS_PROBE_TIMEOUT_SECONDS + 5) * 1000,
        })
        return result.stdout.includes('OK')
      }
      return await this.evaluateEgressProbe(probe, allowRule, canary)
    } catch (error) {
      return {
        state: 'inconclusive',
        detail: `The Sprites egress probe could not run: ${String((error as Error)?.message ?? error)}`,
        remediation:
          'Check that SPRITE_TOKEN can create sprites and that the organization has capacity.',
      }
    } finally {
      if (created) {
        await client.deleteSprite(probeName).catch((error: unknown) => {
          logger.warn('Failed to delete egress probe sprite', { probeName, error })
        })
      }
    }
  }

  /** Legacy egress probe path for injected {@link SpritesClientLike} doubles. */
  private async verifyEgressLegacy(
    probeName: string,
    allowRule: PolicyRule | undefined,
    canary: string,
  ): Promise<EgressVerdict> {
    const client = this.legacyClient!
    let sprite: SpriteLike | undefined
    try {
      sprite = await client.createSprite(probeName, {
        urlSettings: { auth: 'sprite' },
        waitForCapacity: true,
      })
      if (this.config.defaultNetworkRules?.length) {
        await sprite.updateNetworkPolicy({ rules: this.config.defaultNetworkRules })
      }
      const probe = async (host: string): Promise<boolean> => {
        const result = await sprite!.execFile(
          'sh',
          [
            '-c',
            `curl -sI --max-time ${EGRESS_PROBE_TIMEOUT_SECONDS} https://${host} > /dev/null && echo OK || echo BLOCKED`,
          ],
          { timeout: (EGRESS_PROBE_TIMEOUT_SECONDS + 5) * 1000 },
        )
        return String(result.stdout ?? '').includes('OK')
      }
      return await this.evaluateEgressProbe(probe, allowRule, canary)
    } catch (error) {
      return {
        state: 'inconclusive',
        detail: `The Sprites egress probe could not run: ${String((error as Error)?.message ?? error)}`,
        remediation:
          'Check that SPRITE_TOKEN can create sprites and that the organization has capacity.',
      }
    } finally {
      if (sprite) {
        await client.deleteSprite(probeName).catch((error: unknown) => {
          logger.warn('Failed to delete egress probe sprite', { probeName, error })
        })
      }
    }
  }

  /** Shared two-sided egress probe verdict evaluator. */
  private async evaluateEgressProbe(
    probe: (host: string) => Promise<boolean>,
    allowRule: PolicyRule | undefined,
    canary: string,
  ): Promise<EgressVerdict> {
    let canaryReachable = await probe(canary)
    const propagationMs = this.config.egressPropagationMs ?? EGRESS_POLICY_PROPAGATION_MS
    if (allowRule && canaryReachable && propagationMs > 0) {
      const deadline = Date.now() + propagationMs
      while (canaryReachable && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, EGRESS_POLICY_POLL_MS))
        canaryReachable = await probe(canary)
      }
    }
    if (!allowRule) {
      return canaryReachable
        ? {
            state: 'open',
            detail:
              'No defaultNetworkRules are configured and a fresh sprite reached ' +
              `https://${canary} — sprite egress is unrestricted.`,
            remediation:
              'Set SpritesConfig.defaultNetworkRules to an allow-list of the domains sandboxes need.',
          }
        : {
            state: 'inconclusive',
            detail:
              `The canary probe to https://${canary} failed with no policy configured — ` +
              'that is indistinguishable from the canary being unreachable.',
          }
    }
    const allowedReachable = await probe(allowRule.domain as string)
    if (allowedReachable && !canaryReachable) {
      return {
        state: 'filtered',
        detail:
          `Sprite network policy enforced: ${allowRule.domain} connected and the ` +
          `non-allowlisted canary ${canary} was denied.`,
      }
    }
    if (canaryReachable) {
      return {
        state: 'open',
        detail: `The non-allowlisted canary ${canary} was reachable despite the configured policy.`,
        remediation: 'Check the sprite network policy rules and their propagation.',
      }
    }
    return {
      state: 'inconclusive',
      detail:
        `Both the allowed target ${allowRule.domain} and the canary failed — the probe ` +
        'cannot distinguish filtering from the sprite having no egress at all.',
    }
  }
}

/**
 * Creates a Fly Sprites sandbox provider.
 *
 * @param config - Provider configuration.
 * @param client - Optional client override, primarily for tests.
 * @returns The provider.
 */
export function createProvider(
  config: SpritesConfig = {},
  client?: SpritesV2Client | SpritesClientLike,
): SandboxProvider {
  return new SpritesSandboxProvider(config, client)
}

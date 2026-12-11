/**
 * Fly Sprites sandbox provider.
 *
 * Drives sprites.dev — persistent, hardware-isolated Linux environments with a
 * durable filesystem, automatic sleep/wake, per-sprite URLs and DNS-based
 * egress policy — through the official `@fly/sprites` SDK.
 *
 * @module
 */

import type { PolicyRule } from '@fly/sprites'
import { SpritesClient } from '@fly/sprites'

import { getLogger } from '@molecule/api-bond'
import type {
  DirEntry,
  EgressVerdict,
  ExecOptions,
  ExecResult,
  Sandbox,
  SandboxConfig,
  SandboxProvider,
  SandboxResources,
} from '@molecule/api-code-sandbox'
import { t } from '@molecule/api-i18n'

import { SPRITES_ACCESS_SHIM_PATH, SPRITES_ACCESS_SHIM_SOURCE } from './access-shim.js'
import { spriteNameFor } from './names.js'
import type { SpritesConfig } from './types.js'

const logger = getLogger()

/** Default Sprites API endpoint. */
const DEFAULT_BASE_URL = 'https://api.sprites.dev'

/** Default sprite-name prefix for provider-owned sandboxes. */
const DEFAULT_NAME_PREFIX = 'mol-'

/** Hostname suffix every sprite URL lives under; Vite must allow it. */
const SPRITES_URL_SUFFIX = '.sprites.app'

/** How long the egress probe's in-sprite curl may take per target, seconds. */
const EGRESS_PROBE_TIMEOUT_SECONDS = 8

/**
 * How long verifyEgress waits for a just-applied network policy to propagate to
 * the sprite dataplane before concluding the canary is genuinely reachable.
 * A policy is not enforced the instant updateNetworkPolicy returns; a one-shot
 * canary probe raced that in production and falsely reported `open`.
 */
const EGRESS_POLICY_PROPAGATION_MS = 30_000

/** Interval between canary re-probes while waiting for policy propagation. */
const EGRESS_POLICY_POLL_MS = 3_000

/**
 * Timeout for `importFiles`' in-sprite `tar -xzf`, in ms. Extraction of a
 * scaffolded source tree (a few MB) on sprite NVMe is sub-second; the budget
 * covers pathological archives without hanging a boot forever.
 */
const IMPORT_EXTRACT_TIMEOUT_MS = 55_000

/** Shell-safe single-quote for paths interpolated into `sh -c` commands. */
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** The exec result slice the provider reads (SDK results satisfy it). */
export interface SpriteExecResultLike {
  stdout: string | Buffer
  stderr: string | Buffer
  exitCode: number
}

/** The directory-entry slice the provider reads from `readdir`. */
export interface SpriteDirentLike {
  name: string
  isDirectory(): boolean
}

/** The filesystem slice the provider consumes (SDK `SpriteFilesystem` satisfies it). */
export interface SpriteFilesystemLike {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  /** The SDK PUTs `data` as the raw body, so a Buffer uploads binary in one call. */
  writeFile(path: string, data: string | Uint8Array): Promise<void>
  readdir(path: string, options: { withFileTypes: true }): Promise<SpriteDirentLike[]>
  rm(path: string): Promise<void>
}

/**
 * The sprite slice the provider (and `ensureService`) consume, structurally.
 * The SDK's `Sprite` class satisfies it; tests inject plain fakes.
 */
export interface SpriteLike {
  readonly name: string
  url?: string
  status?: string
  /**
   * ONLY `execFile` is used by this bond. The SDK's string `exec(command)`
   * naive-splits on whitespace and runs the first token as the BINARY — no
   * shell — so `mkdir -p x && y` becomes `mkdir` with `&&` as an argument
   * (observed: uutils mkdir rejecting `-d` from a piped `base64 -d`). Every
   * molecule caller passes shell syntax, so commands go through
   * `execFile('sh', ['-c', command])`.
   */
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
 * The slice of the `@fly/sprites` SDK client the provider consumes,
 * structurally. Tests inject a plain object; production wraps a real
 * {@link SpritesClient}.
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
 * Maps a sprite status string onto the core's four-state union.
 *
 * LOSSY BY DESIGN: sprites report richer states (`running`, `warm`, `cold`,
 * transitional strings). `warm` maps to `sleeping` and `cold` to `stopped`,
 * but BOTH auto-wake on the next request — a `stopped` sprite is not dead the
 * way a stopped container is, just slower to resume (its filesystem restores
 * from object storage). Unknown transitional states map to `creating` so
 * pollers keep polling rather than giving up.
 *
 * @param status - The sprite's reported status.
 * @returns The core sandbox status.
 */
export function mapSpriteStatus(status: string | undefined): Sandbox['status'] {
  switch ((status ?? '').toLowerCase()) {
    case 'running':
      return 'running'
    case 'warm':
      return 'sleeping'
    case 'cold':
      return 'stopped'
    default:
      return 'creating'
  }
}

/**
 * Detects the SDK's not-found failures without depending on its error class
 * shape: `APIError` carries `statusCode`, and some paths surface bare
 * `... not found` messages.
 *
 * @param error - The caught value.
 * @returns Whether it denotes a missing sprite/resource.
 */
const isNotFound = (error: unknown): boolean => {
  const e = error as { statusCode?: number; status?: number } | null
  return (e?.statusCode ?? e?.status) === 404
}

/**
 * Collects an SDK exec result into the core's string-based shape. The SDK
 * throws `ExecError` (carrying the same result) for non-zero exits in some
 * paths; callers of the CORE contract inspect `exitCode` instead, so both
 * paths funnel here.
 *
 * @param result - The SDK result.
 * @returns The core result.
 */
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
 * `/etc/mol/env` is sourced by every launcher the platform layer starts, so a
 * name with a newline, a backtick or `$()` in it is a command of its own.
 * Values have their line breaks stripped; a name is refused.
 *
 * @param env - The variables a caller asked for.
 * @throws {Error} When a name is not a shell identifier.
 */
function assertEnvNames(env: Record<string, string>): void {
  for (const name of Object.keys(env)) {
    if (ENV_NAME_PATTERN.test(name)) continue
    throw new Error(
      t(
        // The same refusal, and the same message, as the flyio bond's.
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
 * from `/etc/mol/env`. Single quotes with embedded-quote escaping; CR/LF are
 * stripped because a value with a newline would smuggle extra shell lines, and
 * a name that is not a shell identifier is refused.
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
 * Builds the `Sandbox` facade over one sprite.
 *
 * File operations go through the SDK's Filesystem API (HTTP), not exec —
 * that keeps them working while a heavy exec is running and preserves the
 * `readDir`-throws-on-missing contract via the API's ENOENT.
 *
 * @param sprite - The SDK sprite handle.
 * @param status - The status observed when the facade was built.
 * @returns The facade.
 */
function buildSandbox(
  sprite: SpriteLike,
  status: Sandbox['status'],
  onUnsupportedFileWatch?: () => void,
): Sandbox {
  const url = sprite.url ?? ''
  const sandbox: Sandbox = {
    id: sprite.name,
    status,
    previewUrl: url,

    // Sprites wake automatically on any request/exec — an explicit start is
    // meaningless, and sleep is the platform's idle policy, not the caller's
    // call. All four are no-ops that keep the core contract satisfied.
    start: async () => {},
    stop: async () => {},
    sleep: async () => {},
    wake: async () => {},

    exec: async (command: string, opts?: ExecOptions): Promise<ExecResult> => {
      try {
        // `sh -c` on purpose — see the SpriteLike.execFile doc: the SDK's
        // string exec has no shell, and molecule callers pass shell syntax.
        const result = await sprite.execFile('sh', ['-c', command], {
          cwd: opts?.cwd,
          env: opts?.env,
          timeout: opts?.timeout,
        })
        return toExecResult(result)
      } catch (error) {
        // The SDK REJECTS on nonzero exit (ExecError carries the result); the
        // core contract is to RESOLVE with the exit code.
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
      // The Filesystem API surfaces ENOENT as an error, which is exactly the
      // core contract: [] means "exists and is empty", never "missing".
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
      // One Filesystem-API PUT for the whole archive (the SDK sends a Buffer as
      // the raw body), then a hardened in-sprite extraction — same flags as the
      // flyio bond: never restore ownership or permission bits from a
      // caller-authored archive (the core contract's privilege-escalation rule).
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

    // The sprite URL routes to whichever service claimed `http_port` (see
    // `ensureService`) — there is no per-port URL scheme, so the port argument
    // cannot vary the result.
    getPreviewUrl: (_port?: number): string => url,

    // Not implemented: the SDK has a FilesystemWatcher, but nothing in the
    // platform consumes provider-level file events yet. Warn once per provider
    // and return a no-op unsubscribe so callers notice the capability gap
    // without crashing optional watchers.
    onFileChange: (_cb): (() => void) => {
      onUnsupportedFileWatch?.()
      return () => {}
    },

    setResources: async (resources: Partial<SandboxResources>): Promise<void> => {
      if (resources.cpu !== undefined || resources.diskMB !== undefined) {
        // The Resources policy only bounds memory. Silently ignoring a CPU or
        // disk ceiling would leave the caller believing it is enforced.
        throw new Error(
          t('codeSandbox.sprites.error.resourcesUnsupported', undefined, {
            defaultValue:
              'Sprites resource policy can only change the memory ceiling; cpu/disk are fixed.',
          }),
        )
      }
      if (resources.memoryMB !== undefined) {
        // NOTE (observed 2026-08-10): applying the limit on a RUNNING sprite
        // did not change the live cgroup (`memory.max` stayed "max") — the
        // limit may only bind on the sprite's next wake. Documented rather
        // than hidden; the policy IS durably recorded either way.
        await sprite.updateResourcesPolicy({ memory: { limitMB: resources.memoryMB } })
      }
    },
  }
  return sandbox
}

/**
 * Fly Sprites implementation of the sandbox provider.
 */
export class SpritesSandboxProvider implements SandboxProvider {
  readonly name = 'sprites'

  private readonly config: SpritesConfig
  private readonly client: SpritesClientLike
  private readonly prefix: string
  /** Emit the `onFileChange` unsupported warning once per provider, not once per sandbox. */
  private warnedNoFileWatch = false

  /**
   * Logs a one-time warning when a caller registers `onFileChange` on a sprite sandbox.
   */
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
   * @param client - SDK client override, primarily for tests.
   */
  constructor(config: SpritesConfig = {}, client?: SpritesClientLike) {
    this.config = config
    this.prefix = config.namePrefix ?? DEFAULT_NAME_PREFIX
    if (client) {
      this.client = client
    } else {
      const token = config.token ?? process.env.SPRITE_TOKEN
      if (!token) {
        throw new Error(
          t('codeSandbox.sprites.error.noToken', undefined, {
            defaultValue: 'Sprites provider needs a token: set SPRITE_TOKEN or pass config.token.',
          }),
        )
      }
      this.client = new SpritesClient(token, {
        baseURL: config.baseUrl ?? process.env.SPRITES_API_URL ?? DEFAULT_BASE_URL,
        timeout: config.requestTimeoutMs ?? 30_000,
      })
    }
  }

  /**
   * Creates (or adopts) the sprite for a project.
   *
   * Volumes are IGNORED on purpose: a sprite's filesystem is already
   * persistent (NVMe while running, object storage while cold), so
   * `volumeName`/`volumeMountPath` have nothing to attach. `templateId`
   * THROWS: sprite checkpoints cannot seed a different sprite, and the core
   * contract forbids silently booting the base image instead of the template
   * the caller named.
   *
   * @param config - The sandbox configuration.
   * @returns The sandbox facade.
   */
  async create(config: SandboxConfig): Promise<Sandbox> {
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
    // Before any sprite exists: refused later, the sprite would be left running.
    assertEnvNames(config.env ?? {})
    const name = spriteNameFor(this.prefix, config.projectId)
    let sprite: SpriteLike
    try {
      sprite = await this.client.createSprite(name, {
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
      // A name collision means the sprite survived a previous partial create
      // (or an adoption race) — its filesystem is durable, so adopt it.
      if (!/already exists/i.test(String((error as Error)?.message ?? ''))) throw error
      logger.info('Adopting existing sprite', { name })
      sprite = await this.client.getSprite(name)
    }

    await this.applyCreationPolicies(sprite, config.env ?? {})

    // NOTE: the sprite URL routes to the PROCESS of the service that claims
    // `http_port` — NOT to whatever else happens to listen on that port. So a
    // `sleep` placeholder here does NOT route to a separately-launched dev
    // server (measured: URL 000 while vite served 200 in-sprite). The consumer
    // that OWNS the dev-server layout (molecule-dev) registers a service whose
    // command IS the dev server, so the bond deliberately registers nothing —
    // it does not know the app's directory or start command.

    return buildSandbox(sprite, mapSpriteStatus(sprite.status ?? 'running'), () =>
      this.warnNoFileWatch(),
    )
  }

  /**
   * Applies the per-sprite pieces creation cannot express: the access-shim
   * preload, the platform env file, and the default network policy.
   *
   * @param sprite - The sprite.
   * @param env - The caller's env vars.
   */
  private async applyCreationPolicies(
    sprite: SpriteLike,
    env: Record<string, string>,
  ): Promise<void> {
    const viteHosts = [SPRITES_URL_SUFFIX, ...(this.config.extraViteAllowedHosts ?? [])]
    // Preload the access(2) EACCES workaround into every node process the
    // sprite's launchers spawn (they source /etc/mol/env first) — see
    // access-shim.ts for the platform bug this papers over, and remove both
    // when Fly fixes cold-restore. The caller's own NODE_OPTIONS come first;
    // the shim is appended (idempotently) so neither clobbers the other.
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
    // /etc/mol/env is the platform layer every molecule launcher sources.
    // Written via exec (not the Filesystem API) so the mkdir and both writes
    // (shim + env) are one round trip.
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
        // The SDK rejects on nonzero exit; surface it as a result so the
        // error below carries the actual stderr.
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
   * Looks up one sandbox by id (= sprite name).
   *
   * @param id - The sprite name.
   * @returns The facade, or `null` when no such sprite exists.
   */
  async get(id: string): Promise<Sandbox | null> {
    try {
      const sprite = await this.client.getSprite(id)
      return buildSandbox(sprite, mapSpriteStatus(sprite.status), () => this.warnNoFileWatch())
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * Lists every provider-owned sandbox.
   *
   * `userId` is accepted for the core signature but not used for filtering —
   * sprites carry no per-user identity; ownership lives in the platform
   * database. Scoped to the name prefix so unrelated sprites in the same
   * organization stay invisible.
   *
   * @param _userId - Unused.
   * @returns All sandboxes under this provider's prefix.
   */
  async list(_userId: string): Promise<Sandbox[]> {
    const out: Sandbox[] = []
    let continuationToken: string | undefined
    do {
      const page = await this.client.listSprites({
        prefix: this.prefix,
        maxResults: 50,
        continuationToken,
      })
      for (const info of page.sprites) {
        const sprite = this.client.sprite(info.name)
        out.push(
          buildSandbox(sprite, mapSpriteStatus((info as { status?: string }).status), () =>
            this.warnNoFileWatch(),
          ),
        )
      }
      continuationToken = page.hasMore ? page.nextContinuationToken : undefined
    } while (continuationToken)
    return out
  }

  /**
   * Destroys a sandbox. Removing a sprite that is already gone is a success —
   * destruction reconciles, and reconciliation re-runs.
   *
   * @param id - The sprite name.
   */
  async destroy(id: string): Promise<void> {
    try {
      await this.client.deleteSprite(id)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  /**
   * OBSERVES whether sprite egress is filtered, with a throwaway sprite.
   *
   * Two-sided, like the Docker bond's probe: an allowed target must connect
   * AND a non-allowlisted canary must fail. One-sided checks lie — "canary
   * failed" alone could be the canary being down, and "allowed target
   * connected" alone says nothing about filtering.
   *
   * Requires `defaultNetworkRules` to name at least one `allow` domain; with
   * no rules configured there is nothing to enforce and the honest verdict
   * for a reachable canary is `open`.
   *
   * @returns What was observed.
   */
  async verifyEgress(): Promise<EgressVerdict> {
    const probeName = `${this.prefix}egress-probe-${Date.now().toString(36)}`
    const allowRule = this.config.defaultNetworkRules?.find(
      (rule: PolicyRule) => rule.action === 'allow' && rule.domain,
    )
    let sprite: SpriteLike | undefined
    try {
      sprite = await this.client.createSprite(probeName, {
        urlSettings: { auth: 'sprite' },
        waitForCapacity: true,
      })
      if (this.config.defaultNetworkRules?.length) {
        await sprite.updateNetworkPolicy({ rules: this.config.defaultNetworkRules })
      }
      const canary = 'example.com'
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
      // A network policy does not take effect the instant updateNetworkPolicy
      // returns — it propagates to the sprite's dataplane over some seconds.
      // Probing the canary ONCE immediately raced that propagation in
      // production (a fresh boot observed the canary still reachable and
      // reported `open`, refusing to create sandboxes) while a slower local
      // run saw it already denied. So when a policy IS configured, POLL the
      // canary until it is denied, up to EGRESS_POLICY_PROPAGATION_MS — only a
      // canary that stays reachable through the whole window is genuinely open.
      // No policy configured ⇒ no propagation to wait for, probe once.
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
    } catch (error) {
      return {
        state: 'inconclusive',
        detail: `The Sprites egress probe could not run: ${String((error as Error)?.message ?? error)}`,
        remediation:
          'Check that SPRITE_TOKEN can create sprites and that the organization has capacity.',
      }
    } finally {
      if (sprite) {
        // Best-effort reap; an orphaned probe sprite costs nothing while idle
        // but pollutes listings.
        await this.client.deleteSprite(probeName).catch((error: unknown) => {
          logger.warn('Failed to delete egress probe sprite', { probeName, error })
        })
      }
    }
  }
}

/**
 * Creates a Fly Sprites sandbox provider.
 *
 * @param config - Provider configuration.
 * @param client - SDK client override, primarily for tests.
 * @returns The provider.
 */
export function createProvider(
  config: SpritesConfig = {},
  client?: SpritesClientLike,
): SandboxProvider {
  return new SpritesSandboxProvider(config, client)
}

/**
 * Fly Sprites 2 (sprites.dev) code sandbox provider.
 *
 * Sprites 2 provides persistent, hardware-isolated Linux microVMs built for
 * agent and dev workloads: durable or ephemeral root filesystems, automatic
 * memory suspend/resume, checkpointing and cross-sprite forking, custom OCI
 * images, per-service public/private HTTPS URLs, and strict DNS/HTTP/address
 * egress policies. This bond speaks the Sprites 2 HTTP + WebSocket API
 * (`Sprites-Api-Version: 2026-12-01`) directly with zero third-party SDK
 * dependencies.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-code-sandbox'
 * import { provider } from '@molecule/api-code-sandbox-flyio-sprites'
 *
 * setProvider(provider)
 * // Requires SPRITE_TOKEN (or SPRITES_TOKEN) in the environment.
 * ```
 *
 * @example
 * ```typescript
 * import { createProvider, ensureServiceV2 } from '@molecule/api-code-sandbox-flyio-sprites'
 *
 * const provider = createProvider({
 *   namePrefix: 'mol-',
 *   urlAuth: 'public',
 *   defaultNetworkRules: [
 *     { domain: 'registry.npmjs.org', action: 'allow' },
 *     { domain: 'github.com', action: 'allow' },
 *   ],
 * })
 * const sandbox = await provider.create({
 *   projectId,
 *   resources: { cpu: 2, memoryMB: 2048, diskMB: 10240 },
 *   env: { NODE_ENV: 'development' },
 * })
 * ```
 *
 * @remarks
 * Observed Sprites 2 platform behavior and design notes:
 *
 * - **API version header (`Sprites-Api-Version: 2026-12-01`):** sent on every
 *   request so responses use the Sprites 2 schema (`max_cpus`, `max_ram_gb`,
 *   `max_disk_gb`, `auto_idle`, `image_url`, `fork`, `suspend`).
 * - **Templates via checkpoint + fork:** `commitTemplate()` snapshots the
 *   source sprite, forks it into a cold private template-holder sprite under
 *   `templatePrefix` (`${namePrefix}tpl-`), checkpoints that holder at `tpl`,
 *   and deletes the temporary source checkpoint so deleting the source sandbox
 *   never breaks the template. `create({ templateId })` forks straight from the
 *   holder sprite; `removeTemplate()` refuses if any live fork still depends on
 *   it.
 * - **Real suspend / resume with honest process-preservation reporting:**
 *   `hibernate()` calls `POST /suspend` and reports `processesPreserved: true`
 *   only when the API confirms `status: 'suspended'` (not `warm_stopped` or
 *   `stopped`). `resume()` calls `POST /start` and reports `processesPreserved`
 *   from the API's `resumed` / `sprite_resumed` signal.
 * - **File reads/listings/deletes run over base64-encoded `exec`:** Sprites 2
 *   removed the Sprites 1 `fs/read`, `fs/list`, and `fs/rm` endpoints (`404`/`409`).
 *   Reading files via `POST /exec` with `output_encoding: 'base64'` and
 *   `stream: true` preserves exact binary bytes with zero UTF-8 loss and no
 *   1 MiB truncation; `writeFile` / `writeFileBytes` write small non-system
 *   files as the default user in one round trip and use `PUT /fs/write` (with
 *   chunking past 16 MiB and default-user ownership preservation) for larger
 *   payloads.
 * - **Resources and idle policy:** `setResources()` updates `max_cpus`,
 *   `max_ram_gb`, and (monotonically growing) `max_disk_gb` via `PUT /v1/sprites/{name}`
 *   (takes effect on next cold start; shrinking disk is refused by Sprites 2).
 *   `setIdleAction()` updates `config.auto_idle` immediately (`'off'` → `false`,
 *   `'stop'` → `'warm'`, `'suspend'` → `'suspend'`).
 * - **Passive inspection and capacity:** `get()`, `describe()`, `find()`,
 *   `list()`, `countActive()`, and `capacity()` never wake sleeping or stopped
 *   sprites; `countActive()` and `capacity()` read the organization-wide
 *   `running` and `running_limit` counts from `GET /v1/sprites`.
 * - **Vite must allow `.sprites.app`:** creation writes
 *   `VITE_ALLOWED_HOSTS=.sprites.app` (plus `extraViteAllowedHosts`) into
 *   `/etc/mol/env`.
 * - **Interactive PTY streaming:** `spawn()` connects to Sprites 2's WebSocket
 *   `/v1/sprites/{name}/exec` endpoint with PTY allocation, terminal resize,
 *   and `POST /exec/{session_id}/kill` teardown.
 *
 * @module
 */

export * from './access-shim.js'
export * from './browser-guard.js'
export * from './client.js'
export * from './names.js'
export * from './provider.js'
export * from './services.js'
export * from './types.js'

import type { SandboxProvider } from '@molecule/api-code-sandbox'

import { createProvider } from './provider.js'

/** Lazily-initialized provider singleton. Defers creation until first use so that env vars / secrets are resolved. */
let _provider: SandboxProvider | null = null
/**
 * The provider implementation.
 */
export const provider: SandboxProvider = new Proxy({} as SandboxProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})

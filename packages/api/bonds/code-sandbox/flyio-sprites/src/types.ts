/**
 * Configuration and policy types for the Fly Sprites 2 sandbox provider.
 *
 * @module
 */

import type { SandboxIdleAction } from '@molecule/api-code-sandbox'

/** Default Sprites 2 API version sent via the `Sprites-Api-Version` header. */
export const SPRITES_API_VERSION = '2026-12-01'

/** Network policy rule action. */
export type PolicyRuleAction = 'allow' | 'deny'

/** Curated Sprites 2 network-policy allowlist preset. */
export type PolicyRuleInclude =
  | 'ai-apis'
  | 'package-registries'
  | 'os-packages'
  | 'source-hosting'
  | 'container-registries'
  | 'cloud-apis'
  | 'fly'
  | 'telemetry'
  | 'schemas'
  | 'defaults'

/** Transport protocol for direct address rules in Sprites 2 network policies. */
export type PolicyRuleProtocol = 'tcp' | 'udp' | 'icmp'

/**
 * Egress rule for a Sprite's network policy (`POST /v1/sprites/{name}/policy/network`).
 *
 * One of:
 * - Domain rule: `{ domain, action, methods?, paths? }` (`api.example.com`, `*.example.com`, `*`)
 * - Curated preset: `{ include }` (e.g. `'package-registries'`, `'defaults'`)
 * - Direct address rule: `{ address, protocol, port? }` (public IPv4, CIDR, or DNS name)
 */
export interface PolicyRule {
  /** Allow or deny matching traffic (for domain rules). */
  action?: PolicyRuleAction
  /** Domain pattern (`api.example.com`, `*.example.com`, or `*`). */
  domain?: string
  /** Curated Sprites 2 preset (`defaults` enables all curated presets). */
  include?: PolicyRuleInclude
  /** Restrict a domain rule to specific HTTP methods. */
  methods?: string[]
  /** Restrict a domain rule to specific URL paths (`/a/b` or `/a/*`). */
  paths?: string[]
  /** Public IPv4 address, CIDR, or DNS name for direct non-HTTP rules. */
  address?: string
  /** Transport protocol for an address rule (`tcp`, `udp`, or `icmp`). */
  protocol?: PolicyRuleProtocol
  /** Destination port for `tcp`/`udp` address rules (not 53; omitted for `icmp`). */
  port?: number
}

/** Sprites 2 `config.auto_idle` value (`true`/`'suspend'`, `'warm'`, or `false`). */
export type SpritesAutoIdle = boolean | 'warm' | 'suspend'

/** Sprites 2 `config.init` mode (`auto`, `systemd`, or `none`). */
export type SpritesInitMode = 'auto' | 'systemd' | 'none'

/** WebSocket constructor compatible with Node.js/undici (`{ headers }` init) or standard WebSocket. */
export type SpritesWebSocketCtor = new (
  url: string,
  protocolsOrInit?: string | string[] | { headers?: Record<string, string> },
) => WebSocket

/**
 * Configuration for the Fly Sprites sandbox provider.
 */
export interface SpritesConfig {
  /**
   * Sprites API token (`fm2_...` on Sprites 2). Falls back to `SPRITE_TOKEN`,
   * then `SPRITES_TOKEN`. Create one in `fly.io/dashboard/ORG/sprites`.
   */
  token?: string
  /** Sprites API base URL. Falls back to `SPRITES_API_URL`, then `https://api.sprites.dev`. */
  baseUrl?: string
  /**
   * Sprites API version sent in the `Sprites-Api-Version` header.
   * Defaults to `'2026-12-01'` (Sprites 2).
   */
  apiVersion?: string
  /**
   * Prefix for every sprite name this provider owns. Defaults to `'mol-'`.
   * Listing, finding, and adoption are scoped to this prefix, so two deployments
   * sharing one Sprites organization must use distinct prefixes.
   */
  namePrefix?: string
  /**
   * Prefix for cold template-holder sprites created by `commitTemplate()`.
   * Defaults to `${namePrefix}tpl-`. Template sprites are excluded from
   * `list()`, `find()`, and `countActive()`.
   */
  templatePrefix?: string
  /**
   * URL auth mode applied to created sprites: `'public'` (anyone with the URL —
   * required for anonymous browser previews) or `'sprite'` (Bearer token
   * required). Defaults to `'public'`.
   */
  urlAuth?: 'public' | 'sprite'
  /** Per-request timeout for Sprites API calls, in ms. Defaults to 30000. */
  requestTimeoutMs?: number
  /**
   * Default OCI image (explicit tag other than `latest`, or `@sha256:...` digest,
   * `linux/amd64`) used when `SandboxConfig.image` is omitted. Omitting both uses
   * the Sprites 2 default Ubuntu + systemd base image.
   */
  defaultImage?: string
  /**
   * Registry credentials (`base64(USER:TOKEN)`) for pulling private OCI images.
   * Used only at Sprite creation and never stored by Sprites.
   */
  imageAuth?: string
  /** Init mode for created sprites (`'auto'`, `'systemd'`, or `'none'`). */
  init?: SpritesInitMode
  /**
   * When `true`, created sprites use an ephemeral disk (reset on cold start;
   * cannot be checkpointed, restored, or forked). Defaults to `false`.
   */
  ephemeralDisk?: boolean
  /**
   * Idle duration (ms, 10000..86400000) before an idle sprite suspends or
   * warm-stops. Omitted uses the platform default (30000ms).
   */
  idleTimeoutMs?: number
  /**
   * Default idle policy applied to created sprites when `SandboxConfig.idleAction`
   * is omitted. Defaults to `'suspend'`.
   */
  defaultIdleAction?: SandboxIdleAction
  /**
   * DNS/HTTP/address egress rules applied to every sprite at creation via the
   * Sprites 2 Network Policy API. Unset means NO policy is applied and sprite
   * egress is unrestricted — `verifyEgress()` will then report `'open'`.
   * Example: `[{ domain: 'registry.npmjs.org', action: 'allow' }]`.
   */
  defaultNetworkRules?: PolicyRule[]
  /**
   * Extra hostnames appended to the scaffolded Vite dev server's
   * `VITE_ALLOWED_HOSTS` (written into `/etc/mol/env` at creation).
   * `.sprites.app` is always included — without it Vite 403s every request
   * arriving through the sprite's public URL.
   */
  extraViteAllowedHosts?: string[]
  /**
   * Whether to install the `/etc/mol/sprites-access-shim.cjs` `access(2)` preload
   * and wire it via `NODE_OPTIONS` in `/etc/mol/env`. Defaults to `true` for
   * backwards compatibility with existing platform launchers and Sprites 1 cold
   * restores; set `false` on pure Sprites 2 workloads that do not need it.
   */
  installAccessShim?: boolean
  /**
   * How long `verifyEgress()` waits for a just-applied network policy to
   * propagate before concluding the canary is genuinely reachable. Defaults to
   * 30000ms. Tests set this to 0.
   */
  egressPropagationMs?: number
  /** Custom `fetch` implementation (primarily for tests). */
  fetch?: typeof globalThis.fetch
  /** Custom `WebSocket` constructor (primarily for tests). */
  WebSocket?: typeof globalThis.WebSocket | SpritesWebSocketCtor
}

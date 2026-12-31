/// <reference types="vitest/config" />
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import process from 'node:process'

import {
  normalizePath,
  type Plugin,
  type PluginOption,
  type ProxyOptions,
  searchForWorkspaceRoot,
  type UserConfig,
  version as viteVersion,
} from 'vite'
import type { VitePluginPWAAPI, VitePWAOptions } from 'vite-plugin-pwa'

import { releaseNotesPlugin } from '@molecule/app-version/build'

import { classMapCandidatesPlugin } from './class-map-candidates.js'
import { moleculeDistWithoutSourcemap } from './molecule-dist-sourcemap.js'
import { vitePwa } from './optional-pwa.js'
import {
  moleculePushServiceWorkerPlugin,
  PUSH_SW_FILENAME,
  type PushServiceWorkerOptions,
} from './push-sw.js'
import { rootRelativeAssetsPlugin } from './root-relative-assets.js'
import {
  svelteKitPrecache,
  svelteKitPwaPlugins,
  svelteKitStaticSite,
  type SvelteKitStaticSiteOptions,
} from './sveltekit.js'
import { passWithNoTestFiles } from './test-files.js'

/** Branding strings used in the PWA manifest. */
export interface DefaultViteConfigBranding {
  APP_NAME: string
  APP_DESCRIPTION: string
  BRAND_COLOR: string
}

/**
 * What a SvelteKit app adds: kit writes its own pages, so the preview-only parts are
 * removed from the finished site rather than from Vite's HTML.
 */
export type FrameworkViteConfigSvelteKit = Pick<
  SvelteKitStaticSiteOptions,
  'transformPage' | 'finishSite'
>

/**
 * Serializable Workbox runtime-caching rule that a `@molecule/*` package can
 * declare in its `package.json` under `"molecule": { "pwaRuntimeCaching": [...] }`.
 */
export interface PackagePwaRuntimeCachingRule {
  /** Regular-expression source matched against request URLs (`new RegExp(urlPattern)`). */
  urlPattern: string
  /** Workbox caching strategy name. */
  handler: 'CacheFirst' | 'CacheOnly' | 'NetworkFirst' | 'NetworkOnly' | 'StaleWhileRevalidate'
  /** Optional Cache Storage bucket name. */
  cacheName?: string
}

/** Serializable options injected into the auto-registered `registerPWA(...)` call. */
export interface FrameworkViteConfigRegisterPwaOptions {
  /** Whether the update banner fetches and renders `release-notes.json`. Defaults to `true`. */
  summary?: boolean
  /** Custom CSS `font-family` for the update banner. */
  fontFamily?: string
}

/** PWA service-worker options accepted by {@link createFrameworkViteConfig} and {@link createDefaultViteConfig}. */
export interface FrameworkViteConfigPwaOptions {
  /**
   * Extra built assets (relative to `dist/`, e.g. `'assets/my-worker-*.js'`,
   * `'**\/sqlite3-*.wasm'`, or a `RegExp`) to include in the service worker's
   * precache manifest alongside the page-load shell. Glob patterns (`*`, `**`,
   * `?`, `{a,b}`) and `RegExp` values are both accepted.
   */
  precache?: readonly (string | RegExp)[]
  /**
   * When `true`, also precache all dynamically imported app chunks reachable
   * from the page entry (for example lazy route/settings panels and locale
   * chunks), skipping any asset handled exclusively by `runtimeCaching`.
   * Defaults to `false` (initial shell + `molecule.pwaPrecache` packages only).
   */
  precacheAppChunks?: boolean
  /**
   * Additional Workbox `runtimeCaching` rules appended to the generated service
   * worker (for example, caching fallback WebAssembly assets on first use).
   */
  runtimeCaching?: NonNullable<NonNullable<VitePWAOptions['workbox']>['runtimeCaching']>
  /**
   * Maximum individual file size in bytes Workbox will precache.
   * Defaults to 10 MiB (`10 * 1024 * 1024`).
   */
  maximumFileSizeToCacheInBytes?: number
  /** Service-worker generation strategy (`'generateSW'` default or `'injectManifest'`). */
  strategies?: VitePWAOptions['strategies']
  /** Custom service-worker source directory (used with `strategies: 'injectManifest'`). */
  srcDir?: VitePWAOptions['srcDir']
  /** Custom service-worker filename (used with `strategies: 'injectManifest'`). */
  filename?: VitePWAOptions['filename']
  /** Service-worker update registration mode. Defaults to `'prompt'`. */
  registerType?: VitePWAOptions['registerType']
  /** Extra static assets in `public/` to include in the precache. */
  includeAssets?: VitePWAOptions['includeAssets']
  /** Web App Manifest overrides (shallow-merged over Molecule's defaults, or `false`). */
  manifest?: VitePWAOptions['manifest']
  /** Workbox `generateSW` overrides (shallow-merged over Molecule's defaults). */
  workbox?: VitePWAOptions['workbox']
  /** Workbox `injectManifest` options (used when `strategies: 'injectManifest'`, e.g. with `@molecule/app-service-worker-default`). */
  injectManifest?: VitePWAOptions['injectManifest']
}

/** Options of {@link createFrameworkViteConfig}. */
export interface FrameworkViteConfigOptions {
  /**
   * The UI framework's Vite plugin and, when the app's styling needs one, its build
   * plugin: `[vue(), tailwindcss()]`, `[sveltekit({ … })]`, `[solid(), tailwindcss()]`.
   */
  plugins: PluginOption[]
  /** Set for a SvelteKit app; its hooks run on the site the adapter writes. */
  svelteKit?: FrameworkViteConfigSvelteKit
  /**
   * Files the dev server transforms before the first request. Defaults to a React
   * app's entry, root component and bonds.
   */
  warmup?: string[]
  /**
   * PWA service-worker options (merged with `molecule.pwaPrecache` /
   * `molecule.pwaRuntimeCaching` declared by installed `@molecule/*` packages),
   * or `false` to disable VitePWA entirely.
   */
  pwa?: false | FrameworkViteConfigPwaOptions
  /**
   * Controls automatic injection of `registerPWA()` from `@molecule/app-pwa-default`.
   * Defaults to `true`. Pass `false` to register manually, or pass
   * `{ summary?, fontFamily? }` to configure the injected call.
   */
  registerPwa?: boolean | FrameworkViteConfigRegisterPwaOptions
  /**
   * Controls emission and `importScripts` inclusion of Molecule's `push-sw.js`
   * web-push handler. Defaults to `true`. Pass `false` to omit it, or
   * `{ suppressWhenFocused: true }` to post messages to focused windows instead
   * of displaying a system notification.
   */
  pushHandler?: boolean | PushServiceWorkerOptions
  /**
   * Whether to emit `release-notes.json` (and stamp commit timestamps) via
   * `releaseNotesPlugin()`. Defaults to `true`. Set `false` to avoid exposing
   * commit summaries publicly.
   */
  releaseNotes?: boolean
}

/** One entry of the service worker's precache manifest. */
type PrecacheEntry = Parameters<
  NonNullable<NonNullable<VitePWAOptions['workbox']>['manifestTransforms']>[number]
>[0][number]

/** The dev server's default warmup: a React app's entry, root component and bonds. */
const REACT_WARMUP = ['src/main.tsx', 'src/App.tsx', 'src/bonds/*.ts']

/** Default browser API route prefix proxied by Vite dev and preview servers. */
const DEFAULT_API_PREFIX = '/api'

/** Matches local loopback HTTP(S) origins whose Host header should stay untouched by the proxy. */
const LOCAL_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i

/** Environment variables that configure the browser API base and Vite dev/preview proxy. */
export interface ViteApiEnv {
  /** Browser API base URL or relative prefix (defaults to `'/api'`). */
  VITE_API_URL?: string
  /** Explicit upstream origin for Vite's dev and preview proxies (e.g. `'http://localhost:4010'`). */
  VITE_API_PROXY_TARGET?: string
  /** Fallback local API port when neither `VITE_API_PROXY_TARGET` nor an absolute `VITE_API_URL` is set. */
  PORT?: string
}

/** Resolved browser API base URL, proxied path prefix, and upstream proxy target. */
export interface ResolvedViteApiConfig {
  /**
   * Canonical browser API base URL (`'/api'`, a custom relative prefix such as `'/v1'`, or an
   * absolute URL with any trailing slash removed). Local origin-only `VITE_API_URL` values
   * (such as `'http://localhost:4010'`) normalize to `'/api'` so browser requests stay same-origin
   * through the Vite proxy with cookies and CSRF headers intact.
   */
  apiBaseUrl: string
  /**
   * Path prefix proxied to the upstream API (always starts with `'/'`, no trailing slash;
   * defaults to `'/api'`).
   */
  apiPrefix: string
  /**
   * Upstream origin that Vite's dev and preview proxies forward to (origin only, no path or
   * trailing slash; e.g. `'http://localhost:4000'` or `'https://api.example.test'`).
   */
  proxyTarget: string
  /**
   * `true` when `proxyTarget` points to loopback (`localhost`, `127.0.0.1`, `[::1]`). Local
   * targets keep `changeOrigin: false` on API and health routes so cookie-authenticated writes
   * preserve the browser's `Host` header for CSRF `Origin` vs `Host` validation.
   */
  isLocalTarget: boolean
}

/**
 * Escapes regular-expression metacharacters in a literal path prefix.
 *
 * @param value - Raw prefix string.
 * @returns Escaped pattern safe for `new RegExp(...)`.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Normalizes an API path prefix: trims whitespace, removes trailing slashes, and ensures a
 * leading slash (returning `''` for empty or root-only paths).
 *
 * @param raw - Raw path or pathname.
 * @returns Normalized prefix (e.g. `'/api'`) or `''`.
 */
function normalizeApiPath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed === '/') return ''
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * Parses an absolute HTTP(S) URL string, returning `null` for relative paths or invalid URLs.
 *
 * @param raw - Candidate URL string.
 * @returns Parsed `URL`, or `null` when not a valid HTTP(S) URL.
 */
function parseHttpUrl(raw: string | undefined): URL | null {
  const trimmed = raw?.trim() ?? ''
  if (!/^https?:\/\//i.test(trimmed)) return null
  try {
    return new URL(trimmed)
  } catch (_error) {
    // Malformed URL strings are treated as non-URL inputs so callers fall back safely.
    return null
  }
}

/**
 * Resolves the canonical browser API base URL from `VITE_API_URL`.
 *
 * - Empty or unset values default to `defaultPrefix` (`'/api'`).
 * - Relative prefixes keep a leading slash and drop trailing slashes (`'/v1/'` -> `'/v1'`).
 * - Absolute URLs with an explicit path preserve origin plus normalized path without a trailing
 *   slash (`'http://localhost:4010/api/'` -> `'http://localhost:4010/api'`).
 * - Origin-only local loopback URLs (`'http://localhost:4010'`, `'http://127.0.0.1:4010/'`)
 *   normalize to `defaultPrefix` (`'/api'`) so local browser requests go through the Vite proxy
 *   instead of bypassing `/api` or breaking same-origin cookies and CSRF checks.
 * - Origin-only external URLs (`'https://api.example.test/'`) preserve their origin without a
 *   trailing slash (`'https://api.example.test'`).
 *
 * @param rawUrl - Raw `VITE_API_URL` value.
 * @param defaultPrefix - Fallback relative API prefix (defaults to `'/api'`).
 * @returns Canonical browser API base URL.
 */
export function resolveApiBaseUrl(
  rawUrl?: string,
  defaultPrefix: string = DEFAULT_API_PREFIX,
): string {
  const fallback = normalizeApiPath(defaultPrefix) || DEFAULT_API_PREFIX
  const trimmed = rawUrl?.trim() ?? ''
  if (!trimmed) return fallback
  const parsed = parseHttpUrl(trimmed)
  if (parsed) {
    const path = normalizeApiPath(parsed.pathname)
    if (!path) {
      return LOCAL_ORIGIN_RE.test(parsed.origin) ? fallback : parsed.origin
    }
    return `${parsed.origin}${path}`
  }
  return normalizeApiPath(trimmed) || fallback
}

/**
 * Derives Vite's dev/preview proxy target origin separately from the browser API base and prefix.
 *
 * Proxy target precedence:
 * 1. Origin of `VITE_API_PROXY_TARGET` (when set to a valid HTTP/HTTPS URL; any path or trailing
 *    slash is stripped).
 * 2. Origin of `VITE_API_URL` (when set to a valid HTTP/HTTPS URL; any path or trailing slash is
 *    stripped).
 * 3. `http://localhost:${PORT || 4000}`.
 *
 * @param env - Environment map (defaults to `process.env`).
 * @returns Resolved browser base URL, proxied API prefix, proxy target origin, and loopback flag.
 */
export function resolveViteApiConfig(env: ViteApiEnv = process.env): ResolvedViteApiConfig {
  const rawApiUrl = env.VITE_API_URL?.trim() ?? ''
  const rawProxyTarget = env.VITE_API_PROXY_TARGET?.trim() ?? ''
  const rawPort = env.PORT?.trim() || '4000'
  const parsedProxyTarget = parseHttpUrl(rawProxyTarget)
  const parsedApiUrl = parseHttpUrl(rawApiUrl)

  const proxyTarget =
    parsedProxyTarget?.origin ?? parsedApiUrl?.origin ?? `http://localhost:${rawPort}`
  const isLocalTarget = LOCAL_ORIGIN_RE.test(proxyTarget)
  const apiPrefix = parsedApiUrl
    ? normalizeApiPath(parsedApiUrl.pathname) || DEFAULT_API_PREFIX
    : rawApiUrl
      ? normalizeApiPath(rawApiUrl) || DEFAULT_API_PREFIX
      : DEFAULT_API_PREFIX
  const apiBaseUrl = resolveApiBaseUrl(rawApiUrl, DEFAULT_API_PREFIX)

  return {
    apiBaseUrl,
    apiPrefix,
    proxyTarget,
    isLocalTarget,
  }
}

/**
 * Normalizes `config.env.VITE_API_URL` so browser code reading `import.meta.env.VITE_API_URL`
 * observes the same canonical base URL contract (stripping trailing slashes and keeping local
 * origin-only values on same-origin `/api` through the proxy).
 *
 * @returns Vite plugin that normalizes `config.env.VITE_API_URL` on config resolution.
 */
function apiBaseUrlNormalizePlugin(): Plugin {
  return {
    name: 'molecule:api-base-url',
    configResolved(config) {
      const raw = config.env?.VITE_API_URL
      if (typeof raw !== 'string' || raw.trim() === '') return
      const normalized = resolveApiBaseUrl(raw)
      if (normalized !== raw) {
        config.env.VITE_API_URL = normalized
      }
    },
  }
}

/**
 * The framework packages that hold state per module copy: two copies in one app split React's
 * hook dispatcher and contexts, Vue's current instance and injections, Svelte's and Solid's
 * reactive owners, and Angular's injector. Each is resolved from the app's root (`resolve.dedupe`),
 * whichever install path an importer reaches it through. Listing one the app does not install
 * changes nothing.
 */
const FRAMEWORK_RUNTIME_PACKAGES = [
  'react',
  'react-dom',
  'react-router',
  'react-router-dom',
  'vue',
  'vue-router',
  'svelte',
  'solid-js',
  '@solidjs/router',
  '@angular/core',
  '@angular/common',
  '@angular/router',
  '@angular/platform-browser',
  'rxjs',
]

/**
 * Serializes the inline ES module snippet injected into the app shell to call `registerPWA()`.
 *
 * @param registerPwaOptions - Optional serializable `registerPWA` banner options.
 * @returns JavaScript module source string.
 */
function buildPwaRegistrationCode(
  registerPwaOptions?: FrameworkViteConfigRegisterPwaOptions,
): string {
  if (!registerPwaOptions || Object.keys(registerPwaOptions).length === 0) {
    return "import { registerPWA } from '@molecule/app-pwa-default'; registerPWA()"
  }
  const safe: FrameworkViteConfigRegisterPwaOptions = {}
  if (typeof registerPwaOptions.summary === 'boolean') safe.summary = registerPwaOptions.summary
  if (typeof registerPwaOptions.fontFamily === 'string') {
    safe.fontFamily = registerPwaOptions.fontFamily
  }
  const arg = Object.keys(safe).length > 0 ? JSON.stringify(safe) : ''
  return `import { registerPWA } from '@molecule/app-pwa-default'; registerPWA(${arg})`
}

/**
 * Schedule the app's registrar from the built HTML, independently of the app
 * entry. Existing config consumers without the optional registrar keep their
 * existing worker and can provide their own registration. SvelteKit never calls
 * `transformIndexHtml` (and warns about every plugin that has one), so a kit app
 * gets the registrar appended to kit's client entry instead.
 *
 * @param svelteKit - Whether the app is a SvelteKit app.
 * @param onPwa - Receives the vite-plugin-pwa API once the config is resolved.
 * @param registerPwaOptions - Optional serialized options forwarded to `registerPWA(...)`.
 * @returns Build-only plugin for the main document.
 */
function pwaRegistrationPlugin(
  svelteKit: boolean,
  onPwa: (pwa: VitePluginPWAAPI | undefined) => void,
  registerPwaOptions?: FrameworkViteConfigRegisterPwaOptions,
): Plugin {
  const registrationCode = buildPwaRegistrationCode(registerPwaOptions)
  let pwa: VitePluginPWAAPI | undefined
  return {
    name: 'molecule:pwa-registration',
    apply: 'build',
    configResolved(config) {
      if (isInstalled('@molecule/app-pwa-default', config.root)) {
        pwa = config.plugins.find((plugin) => plugin.name === 'vite-plugin-pwa')?.api
      }
      onPwa(pwa)
    },
    ...(svelteKit
      ? {
          transform(code, id) {
            if (pwa?.disabled !== false || this.environment.config.consumer !== 'client') return
            // Kit's client bootstrap input for this build, which exists even without
            // user client hooks.
            const { input } = this.environment.config.build.rollupOptions
            const entry =
              typeof input === 'string'
                ? input
                : Array.isArray(input)
                  ? undefined
                  : (input?.['entry/start'] ?? input?.bundle)
            if (entry && id === normalizePath(entry)) {
              return { code: `${code}\n${registrationCode}\n`, map: null }
            }
          },
        }
      : {
          transformIndexHtml: {
            // Run before Vite processes the HTML imports so the registrar is bundled
            // in the precached page entry, even when the app replaces its own entry.
            order: 'pre' as const,
            handler() {
              if (pwa?.disabled !== false) return
              return [{ tag: 'script', attrs: { type: 'module' }, children: registrationCode }]
            },
          },
        }),
  }
}

/**
 * Records the client files a first page load runs: the scripts and stylesheets the built
 * HTML references, each chunk those import statically (followed through), and the CSS the
 * chunks import — plus any dynamically imported provider chunk whose modules belong to a
 * `@molecule/*` package declaring `molecule.pwaPrecache` (and its static imports/CSS) so
 * lazy-loaded offline storage providers work offline without manual `pwa.precache` globs.
 * Read from the bundle because Rolldown names shared and runtime chunks freely
 * (`app-*.js`, `rolldown-runtime-*.js`): a precache that matched `assets/index-*.js` by
 * name left them out, and offline the entry's import of them failed and the page stayed blank.
 *
 * @param shell - Filled with the files, relative to the build output.
 * @param options - Controls shell collection and lazy `pwaPrecache` package chunk tracking.
 * @returns Build-only plugin.
 */
function pageLoadFilesPlugin(
  shell: Set<string>,
  options: {
    includeShell?: boolean
    includeDynamicImports?: boolean
    precachePackageDirs?: readonly string[]
    runtimeCachePatterns?: readonly RegExp[]
  } = {},
): Plugin {
  const includeShell = options.includeShell ?? true
  const includeDynamicImports = options.includeDynamicImports ?? false
  const normalizedPackageDirs = (options.precachePackageDirs ?? []).map((dir) => {
    const clean = dir.split(sep).join('/')
    return clean.endsWith('/') ? clean : `${clean}/`
  })
  const runtimeCachePatterns = options.runtimeCachePatterns ?? []
  const belongsToPrecachePackage = (moduleId: string): boolean => {
    if (normalizedPackageDirs.length === 0) return false
    const clean = moduleId.split(/[?#]/, 1)[0].split(sep).join('/')
    return normalizedPackageDirs.some((dir) => clean.startsWith(dir))
  }
  const isRuntimeCachedOnly = (fileName: string): boolean =>
    runtimeCachePatterns.some((pattern) => pattern.test(fileName))

  return {
    name: 'molecule:precache-page-load',
    apply: 'build',
    generateBundle: {
      // After Vite writes the HTML into the bundle.
      order: 'post',
      handler(_options, bundle) {
        if (this.environment && this.environment.config.consumer !== 'client') return
        shell.clear()
        const visit = (fileName: string): void => {
          if (shell.has(fileName) || isRuntimeCachedOnly(fileName)) return
          const output = bundle[fileName]
          if (!output) return
          shell.add(fileName)
          if (output.type !== 'chunk') return
          for (const css of output.viteMetadata?.importedCss ?? []) shell.add(css)
          for (const imported of output.imports) visit(imported)
          if (includeDynamicImports) {
            for (const dynImported of output.dynamicImports) visit(dynImported)
          }
        }
        const providerChunks = new Set<string>()
        for (const output of Object.values(bundle)) {
          if (output.type === 'chunk') {
            if (includeShell && output.isEntry) visit(output.fileName)
            if (
              normalizedPackageDirs.length > 0 &&
              output.moduleIds.some((id) => belongsToPrecachePackage(id))
            ) {
              providerChunks.add(output.fileName)
              visit(output.fileName)
            }
          }
          if (includeShell && output.type === 'asset' && output.fileName.endsWith('.html')) {
            const html = String(output.source)
            for (const match of html.matchAll(/\s(?:src|href)="\/?([^"?#]+\.(?:js|css))"/g)) {
              visit(match[1])
            }
          }
        }
        // If a lazy wrapper module statically imports a split-out `pwaPrecache`
        // provider chunk (directly or through another wrapper chunk), include
        // it too so dynamic `import()` of the wrapper succeeds offline.
        if (providerChunks.size > 0) {
          let added = true
          while (added) {
            added = false
            for (const output of Object.values(bundle)) {
              if (
                output.type === 'chunk' &&
                !providerChunks.has(output.fileName) &&
                !isRuntimeCachedOnly(output.fileName) &&
                output.imports.some((imp) => providerChunks.has(imp))
              ) {
                providerChunks.add(output.fileName)
                visit(output.fileName)
                added = true
              }
            }
          }
        }
      },
    },
  }
}

/**
 * `react` and `react-dom` pinned to the one copy this app resolves. An install
 * inside the app gives it its own React beside the workspace's, the
 * `@molecule/*` packages still resolve the workspace's, and the preview went
 * blank with "Invalid hook call" until an alias like this one was written by
 * hand. `dedupe` alone did not prevent it.
 *
 * @param appRoot - The app directory (where its package.json is).
 * @returns Alias entries for the copies that resolve; none when React is absent.
 */
export function singleReactAliases(appRoot: string): Record<string, string> {
  const req = createRequire(resolve(appRoot, 'package.json'))
  const aliases: Record<string, string> = {}
  for (const name of ['react', 'react-dom']) {
    try {
      aliases[name] = dirname(req.resolve(`${name}/package.json`))
    } catch (_error) {
      // Not installed for this app: nothing to pin.
    }
  }
  return aliases
}

/**
 * Whether the package a specifier names is installed for this app. An
 * `optimizeDeps.include` entry that is not installed makes Vite log "Failed to
 * resolve dependency" and re-scan on every discovery, which can drop the dev
 * server mid-reoptimize. Checked by directory, not `require.resolve`, so an
 * ESM-only package or a subpath export still counts.
 *
 * @param spec - A bare specifier, e.g. `react/jsx-runtime` or `@scope/pkg/sub`.
 * @param appRoot - The app directory to search upward from.
 * @returns `true` when `node_modules/<package>` exists at or above `appRoot`.
 */
export function isInstalled(spec: string, appRoot: string): boolean {
  const parts = spec.split('/')
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  let dir = resolve(appRoot)
  for (;;) {
    if (existsSync(resolve(dir, 'node_modules', name, 'package.json'))) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/**
 * Whether a value is a list of strings.
 *
 * @param value - The value to check.
 * @returns True for an array whose every item is a string.
 */
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const VALID_WORKBOX_HANDLERS = new Set<PackagePwaRuntimeCachingRule['handler']>([
  'CacheFirst',
  'CacheOnly',
  'NetworkFirst',
  'NetworkOnly',
  'StaleWhileRevalidate',
])

/**
 * Compiles a relative-path glob pattern (`*`, `**`, `?`, `{a,b}`) into a `RegExp`
 * matching Workbox precache entry URLs (e.g. `assets/sqlite3-Ab12.wasm`).
 *
 * @param glob - Glob pattern string.
 * @returns Anchored regular expression.
 */
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/^\/+/, '')
  let pattern = '^'
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          pattern += '(?:.*/)?'
          i += 2
        } else {
          pattern += '.*'
          i += 1
        }
      } else {
        pattern += '[^/]*'
      }
    } else if (ch === '?') {
      pattern += '[^/]'
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i + 1)
      if (close > i) {
        const alts = normalized
          .slice(i + 1, close)
          .split(',')
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        pattern += `(?:${alts.join('|')})`
        i = close
      } else {
        pattern += '\\{'
      }
    } else {
      pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  pattern += '$'
  return new RegExp(pattern)
}

/**
 * Finds the nearest `node_modules/<name>/package.json` walking upward from `appRoot`.
 *
 * @param appRoot - Directory to search upward from.
 * @param name - Package name.
 * @returns Absolute path to `package.json`, or `null` if not installed.
 */
function findInstalledManifest(appRoot: string, name: string): string | null {
  let dir = resolve(appRoot)
  for (let i = 0; i < 8; i++) {
    const manifest = resolve(dir, 'node_modules', name, 'package.json')
    if (existsSync(manifest)) return manifest
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Collects `molecule.pwaPrecache` and `molecule.pwaRuntimeCaching` metadata from
 * the app's declared `@molecule/*` packages (and their transitive `@molecule/*`
 * dependencies), so packages that ship dedicated workers or `.wasm` assets
 * configure offline PWA caching automatically without app-side boilerplate.
 *
 * @param appRoot - The app's root directory.
 * @param packages - Declared `@molecule/*` package names from the app's `package.json`.
 * @returns Aggregated precache glob strings and runtime-caching rules.
 */
function declaredPwaRules(
  appRoot: string,
  packages: string[],
): {
  precache: string[]
  precachePackageDirs: string[]
  runtimeCaching: PackagePwaRuntimeCachingRule[]
} {
  const precache: string[] = []
  const precachePackageDirs = new Set<string>()
  const runtimeCaching: PackagePwaRuntimeCachingRule[] = []
  const seenRules = new Set<string>()
  const visited = new Set<string>()
  const queue = [...packages]

  while (queue.length > 0) {
    const name = queue.shift()!
    if (visited.has(name)) continue
    visited.add(name)
    const manifest = findInstalledManifest(appRoot, name)
    if (!manifest) continue

    let parsed: {
      dependencies?: Record<string, string>
      molecule?: { pwaPrecache?: unknown; pwaRuntimeCaching?: unknown }
    }
    try {
      parsed = JSON.parse(readFileSync(manifest, 'utf8')) as typeof parsed
    } catch (error) {
      throw new Error(`[vite-config-default] could not read ${manifest}.`, { cause: error })
    }

    for (const dep of Object.keys(parsed.dependencies ?? {})) {
      if (dep.startsWith('@molecule/') && !visited.has(dep)) queue.push(dep)
    }

    const declaredPrecache = parsed.molecule?.pwaPrecache
    if (declaredPrecache !== undefined) {
      if (!isStringList(declaredPrecache)) {
        throw new Error(
          `[vite-config-default] ${name}'s package.json molecule.pwaPrecache must be a list of glob strings.`,
        )
      }
      for (const glob of declaredPrecache) {
        if (!precache.includes(glob)) precache.push(glob)
      }
      if (declaredPrecache.length > 0) {
        const pkgDir = dirname(manifest)
        precachePackageDirs.add(pkgDir)
        try {
          precachePackageDirs.add(realpathSync(pkgDir))
        } catch (_error) {
          // Non-symlink or unresolvable realpath; logical directory is already recorded.
        }
      }
    }

    const declaredRuntime = parsed.molecule?.pwaRuntimeCaching
    if (declaredRuntime !== undefined) {
      if (!Array.isArray(declaredRuntime)) {
        throw new Error(
          `[vite-config-default] ${name}'s package.json molecule.pwaRuntimeCaching must be a list of runtime-caching rules.`,
        )
      }
      for (const raw of declaredRuntime) {
        const rule = raw as Partial<PackagePwaRuntimeCachingRule> | null
        if (
          !rule ||
          typeof rule !== 'object' ||
          typeof rule.urlPattern !== 'string' ||
          !rule.urlPattern ||
          typeof rule.handler !== 'string' ||
          !VALID_WORKBOX_HANDLERS.has(rule.handler) ||
          (rule.cacheName !== undefined && typeof rule.cacheName !== 'string')
        ) {
          throw new Error(
            `[vite-config-default] ${name}'s package.json molecule.pwaRuntimeCaching entry must specify { urlPattern: string, handler: WorkboxHandler, cacheName?: string }.`,
          )
        }
        try {
          new RegExp(rule.urlPattern)
        } catch (error) {
          throw new Error(
            `[vite-config-default] ${name}'s package.json molecule.pwaRuntimeCaching urlPattern "${rule.urlPattern}" is not a valid RegExp.`,
            { cause: error },
          )
        }
        const key = `${rule.urlPattern}\0${rule.handler}\0${rule.cacheName ?? ''}`
        if (!seenRules.has(key)) {
          seenRules.add(key)
          runtimeCaching.push({
            urlPattern: rule.urlPattern,
            handler: rule.handler,
            ...(rule.cacheName ? { cacheName: rule.cacheName } : {}),
          })
        }
      }
    }
  }

  return { precache, precachePackageDirs: [...precachePackageDirs], runtimeCaching }
}

/**
 * The vitest setup files the app's declared `@molecule/*` packages name in their package.json
 * (`"molecule": { "vitestSetupFiles": ["@molecule/app-vue/testing/setup"] }`), in the order the
 * app declares them. Each manifest is read where Node resolves the package from the app (the
 * nearest `node_modules/<name>` on the way up), and only the app's own dependencies count: a
 * workspace installs every framework's binding beside a React app.
 *
 * @param appRoot - The app's directory.
 * @param packages - The `@molecule/*` names the app's package.json declares.
 * @returns The setup files, each once.
 * @throws {Error} When a package's `molecule.vitestSetupFiles` is not a list of module specifiers,
 *   or its package.json does not parse.
 */
function declaredTestSetupFiles(appRoot: string, packages: string[]): string[] {
  const files: string[] = []
  for (const name of packages) {
    let dir = resolve(appRoot)
    for (let i = 0; i < 8; i++) {
      const manifest = resolve(dir, 'node_modules', name, 'package.json')
      if (existsSync(manifest)) {
        let declared: unknown
        try {
          declared = (
            JSON.parse(readFileSync(manifest, 'utf8')) as {
              molecule?: { vitestSetupFiles?: unknown }
            }
          ).molecule?.vitestSetupFiles
        } catch (error) {
          throw new Error(`[vite-config-default] could not read ${manifest}.`, { cause: error })
        }
        if (declared === undefined) break
        if (!isStringList(declared))
          throw new Error(
            `[vite-config-default] ${name}'s package.json molecule.vitestSetupFiles must be a list of module specifiers.`,
          )
        for (const file of declared) if (!files.includes(file)) files.push(file)
        break
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return files
}

/**
 * Serves a self-unregistering service worker at the PWA worker URL during
 * `vite` dev (`apply: 'serve'`). Without this, a production service worker
 * previously registered on the same localhost port (for example from a prior
 * `vite preview` or production build) keeps intercepting every navigation with
 * stale precached `dist/` bundles because Vite's SPA fallback returns
 * `text/html` for `/sw.js`, causing the browser's worker update check to fail.
 *
 * @param filename - Configured service worker filename (defaults to `'sw.js'`).
 * @returns A serve-only Vite plugin that unregisters stale workers in dev.
 */
function devServiceWorkerCleanupPlugin(filename = 'sw.js'): Plugin {
  const swPath = `/${filename.replace(/^\/+/, '').replace(/\.ts$/, '.js')}`
  const body = [
    "self.addEventListener('install', () => {",
    '  self.skipWaiting()',
    '})',
    "self.addEventListener('activate', (event) => {",
    '  event.waitUntil(',
    '    Promise.resolve()',
    '      .then(() =>',
    "        typeof caches !== 'undefined'",
    '          ? caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key))))',
    '          : undefined,',
    '      )',
    '      .then(() => self.registration.unregister())',
    "      .then(() => self.clients.matchAll({ type: 'window' }))",
    '      .then((clients) =>',
    '        Promise.all(',
    "          clients.map((client) => (typeof client.navigate === 'function' ? client.navigate(client.url) : undefined)),",
    '        ),',
    '      ),',
    '  )',
    '})',
    '',
  ].join('\n')
  return {
    name: 'molecule:dev-sw-cleanup',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?')[0]
        if (pathname !== swPath || (req.method && req.method !== 'GET' && req.method !== 'HEAD')) {
          next()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(req.method === 'HEAD' ? undefined : body)
      })
    },
  }
}

/**
 * Serves `/manifest.webmanifest` and injects `<link rel="manifest">` during
 * `vite` dev (`apply: 'serve'`) when PWA is enabled. Without this, browsers
 * report `no-manifest` in dev and never fire `beforeinstallprompt`, so
 * "Install the app" controls always fall back to manual instructions during
 * local development.
 *
 * @param manifest - Resolved PWA manifest object.
 * @returns A serve-only Vite plugin exposing the manifest in dev mode.
 */
function devManifestPlugin(manifest: Record<string, unknown>): Plugin {
  const manifestJson = JSON.stringify(manifest, null, 2)
  return {
    name: 'molecule:dev-manifest',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?')[0]
        if (
          pathname !== '/manifest.webmanifest' ||
          (req.method && req.method !== 'GET' && req.method !== 'HEAD')
        ) {
          next()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(req.method === 'HEAD' ? undefined : manifestJson)
      })
    },
    transformIndexHtml() {
      return [
        {
          tag: 'link',
          attrs: { rel: 'manifest', href: '/manifest.webmanifest' },
          injectTo: 'head',
        },
      ]
    },
  }
}

/**
 * The Vite config every Molecule app uses, for any UI framework: the framework's
 * plugins plus the PWA, push worker, release notes and root-relative asset plugins,
 * molecule-package pre-bundle exclusion, one module identity per package, the dev
 * server and `vite preview` proxy for `/api`, `/health` and `/socket.io` (ws), and the
 * standard env conventions. A SvelteKit app passes `svelteKit`, and the PWA steps run on
 * the site kit's adapter writes.
 *
 * ```ts
 * import vue from '@vitejs/plugin-vue'
 * import { defineConfig } from 'vite'
 * import { createFrameworkViteConfig } from '@molecule/app-vite-config-default/framework'
 * import { APP_DESCRIPTION, APP_NAME, BRAND_COLOR } from './src/branding.js'
 *
 * export default defineConfig(
 *   createFrameworkViteConfig({ APP_NAME, APP_DESCRIPTION, BRAND_COLOR }, { plugins: [vue()] }),
 * )
 * ```
 *
 * The config also gives Tailwind the classes of the app's class-map calls. Tailwind writes CSS
 * only for class names it finds written out, and `cm.sp('px', 4)` does not contain `px-4`: a
 * plugin reads every call in the app and in its `@molecule` packages and adds the classes they
 * return to the stylesheet that imports `tailwindcss`, before the Tailwind plugin compiles it,
 * and gives that stylesheet the Tailwind bond's theme without its list of every value a primitive
 * can return. A call with a value the build cannot see (a prop, a number computed while the app
 * runs) stops the build with the file, the line and what to write.
 *
 * @param branding - The PWA manifest's name, description and theme color.
 * @param options - The framework's plugins, SvelteKit hooks and the dev server warmup.
 * @returns The config; pass it to `defineConfig`, or `mergeConfig` it with the app's own.
 */
export function createFrameworkViteConfig(
  branding: DefaultViteConfigBranding,
  options: FrameworkViteConfigOptions,
): UserConfig {
  const appRoot = process.cwd()
  // Discover the @molecule/* packages to exclude from Vite's dep
  // pre-bundling — bond state uses module-level singletons, and
  // pre-bundling would create duplicate instances that break the bond
  // system. npm workspaces hoist @molecule/* to the workspace-root
  // node_modules, so `node_modules/@molecule` doesn't exist next to the
  // consuming app's config — walk up from the app, as the React aliases
  // and declared locale dependencies below do. This package may itself be
  // symlinked into a store whose dependency closure is not the app's install.
  let moleculePackages: string[] = []
  const findMoleculeDir = (): string | null => {
    let dir = resolve(appRoot)
    for (let i = 0; i < 8; i++) {
      try {
        const candidate = resolve(dir, 'node_modules/@molecule')
        // An EMPTY @molecule dir (left by npm-workspaces hoisting) must not stop
        // the walk: an empty exclusion list pre-bundles every @molecule package
        // the app imports, which gives each a second module identity (duplicate
        // bond registries and React contexts).
        if (readdirSync(candidate).length > 0) return candidate
      } catch (_error) {
        /* keep walking — readdirSync throws when the candidate path does not exist, which is expected on every parent dir until @molecule is found */
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  }
  const moleculeDir = findMoleculeDir()

  // EXCEPTION to the exclusion: locale bond packages ARE pre-bundled. They
  // are pure data (translation dictionaries — no bond singletons, so the
  // duplicate-instance concern does not apply), and each one eagerly
  // re-exports ~81 language modules. Served unbundled, a dev-mode first load
  // fans out into thousands of individual module requests (~2,400 for a
  // typical fleet app) — slow everywhere, and inside the molecule.dev
  // preview iframe (which loads alongside the IDE's own module traffic) it
  // can exhaust the browser's request budget
  // (net::ERR_INSUFFICIENT_RESOURCES), permanently failing the app's ES
  // module graph. Pre-bundling collapses each locale package to one chunk.
  // Only the consuming app's DECLARED locale dependencies are included so
  // Vite never optimizes packages the app doesn't use.
  const isLocaleBondPackage = (name: string): boolean => name.startsWith('@molecule/app-locales-')
  let localePackages: string[] = []
  let declaredMoleculePackages: string[] = []
  let appPackageVersion: string | undefined
  try {
    const appPkg = JSON.parse(readFileSync(resolve(appRoot, 'package.json'), 'utf8')) as {
      version?: string
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    if (typeof appPkg.version === 'string' && appPkg.version.trim()) {
      appPackageVersion = appPkg.version.trim()
    }
    localePackages = Object.keys(appPkg.dependencies ?? {}).filter(isLocaleBondPackage)
    declaredMoleculePackages = [
      ...Object.keys(appPkg.dependencies ?? {}),
      ...Object.keys(appPkg.devDependencies ?? {}),
    ].filter((name) => name.startsWith('@molecule/'))
  } catch (_error) {
    /* no readable package.json in cwd — keep every @molecule package excluded */
  }
  const testSetupFiles = declaredTestSetupFiles(appRoot, declaredMoleculePackages)
  const declaredPwa = declaredPwaRules(appRoot, declaredMoleculePackages)

  // Collect per-package `molecule.viteOptimizeInclude` declarations from
  // every installed @molecule/* package.json. Each package that depends
  // on a CJS-shim library (one whose dist uses `module.exports.default =
  // X`) declares it here so Vite pre-bundles it for downstream apps and
  // the "does not provide an export named 'default'" runtime crash
  // can't recur. Example:
  //   { "molecule": { "viteOptimizeInclude": ["quill", "quill-delta"] } }
  const declaredOptimizeIncludes = new Set<string>()
  const linkedOptimizeIncludes = new Set<string>()
  const externalWorkspaces = new Set<string>()
  if (moleculeDir) {
    const prefix = dirname(realpathSync(dirname(moleculeDir)))
    const entries = readdirSync(moleculeDir)
    moleculePackages = entries.map((name) => `@molecule/${name}`)
    for (const entry of entries) {
      try {
        const packageDir = resolve(moleculeDir, entry)
        const pkgPath = resolve(packageDir, 'package.json')
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          molecule?: { viteOptimizeInclude?: string[] }
        }
        const source = lstatSync(packageDir).isSymbolicLink() ? realpathSync(packageDir) : null
        const location = source && relative(prefix, source)
        const external =
          location && (location === '..' || isAbsolute(location) || location.startsWith(`..${sep}`))
        if (external && source) externalWorkspaces.add(searchForWorkspaceRoot(source))
        for (const dep of pkg.molecule?.viteOptimizeInclude ?? []) {
          if (external && source && isInstalled(dep, source))
            linkedOptimizeIncludes.add(`@molecule/${entry} > ${dep}`)
          else declaredOptimizeIncludes.add(dep)
        }
      } catch (error) {
        // A skipped package.json silently drops whatever CJS deps it declared,
        // and the consequence is a WHITE SCREEN: the library gets served raw, the
        // bond's `import { X } from 'lib'` throws "does not provide an export
        // named X", setupProviders() never returns, and React never renders. Every
        // test then fails with no network traffic and nothing anywhere pointing at
        // the cause — that is exactly how meditation-app and music-daw lost their
        // entire suites (0/68 and 160/176) to a missing `howler` entry.
        //
        // Not every @molecule dir has a parseable package.json (.bin, partial
        // installs), so this stays non-fatal — but it must not be silent. A
        // concurrent install relinking node_modules/@molecule is enough to hit it.
        console.warn(
          `[vite-config-default] could not read @molecule/${entry}/package.json — any ` +
            `molecule.viteOptimizeInclude it declares will be MISSING from optimizeDeps.`,
          error,
        )
      }
    }
  }

  const svelteKit = options.svelteKit
  const pwaEnabled = options.pwa !== false
  const pwaConfig: FrameworkViteConfigPwaOptions | undefined =
    typeof options.pwa === 'object' ? options.pwa : undefined
  const pushHandlerEnabled = options.pushHandler !== false
  const pushHandlerOptions: PushServiceWorkerOptions | undefined =
    typeof options.pushHandler === 'object' ? options.pushHandler : undefined
  const registerPwaEnabled = pwaEnabled && options.registerPwa !== false
  const registerPwaOptions: FrameworkViteConfigRegisterPwaOptions | undefined =
    typeof options.registerPwa === 'object' ? options.registerPwa : undefined
  const releaseNotesEnabled = options.releaseNotes !== false

  const pageLoad = new Set<string>()
  const extraPrecacheEntries: (string | RegExp)[] = [
    ...declaredPwa.precache,
    ...(pwaConfig?.precache ?? []),
  ]
  const extraGlobPatterns: string[] = []
  let hasRegExpPrecache = false
  for (const entry of extraPrecacheEntries) {
    if (typeof entry === 'string') {
      if (!extraGlobPatterns.includes(entry)) extraGlobPatterns.push(entry)
    } else {
      hasRegExpPrecache = true
    }
  }
  if (hasRegExpPrecache && !extraGlobPatterns.includes('**/*.{js,mjs,css,wasm}')) {
    extraGlobPatterns.push('**/*.{js,mjs,css,wasm}')
  }
  const extraPrecacheMatchers = extraPrecacheEntries.map((entry) =>
    typeof entry === 'string' ? globToRegExp(entry) : entry,
  )
  const matchesExtraPrecache = (url: string): boolean =>
    extraPrecacheMatchers.some((matcher) => matcher.test(url))
  const combinedRuntimeCaching: NonNullable<
    NonNullable<VitePWAOptions['workbox']>['runtimeCaching']
  > = [
    ...declaredPwa.runtimeCaching.map((rule) => ({
      urlPattern: new RegExp(rule.urlPattern),
      handler: rule.handler,
      ...(rule.cacheName ? { options: { cacheName: rule.cacheName } } : {}),
    })),
    ...(pwaConfig?.runtimeCaching ?? []),
    ...(pwaConfig?.workbox?.runtimeCaching ?? []),
  ]
  // Workbox fetches each precache entry in order before the worker can serve the shell.
  // Apple launch artwork is linked in the HTML and loaded by the device as needed.
  const launchArtwork = 'icons/splash-+([0-9])x+([0-9]).svg'
  const defaultManifest = {
    name: branding.APP_NAME,
    short_name: branding.APP_NAME,
    description: branding.APP_DESCRIPTION,
    theme_color: branding.BRAND_COLOR,
    background_color: '#ffffff',
    display: 'standalone' as const,
    start_url: '/',
    icons: [
      { src: '/icons/icon-192.svg', sizes: '192x192', type: 'image/svg+xml' },
      { src: '/icons/icon-512.svg', sizes: '512x512', type: 'image/svg+xml' },
      {
        src: '/icons/icon-512.svg',
        sizes: '512x512',
        type: 'image/svg+xml',
        purpose: 'maskable' as const,
      },
    ],
  }
  const resolvedManifest =
    pwaConfig?.manifest === false
      ? false
      : pwaConfig?.manifest && typeof pwaConfig.manifest === 'object'
        ? { ...defaultManifest, ...pwaConfig.manifest }
        : defaultManifest

  const userImportScripts = pwaConfig?.workbox?.importScripts ?? []
  const mergedImportScripts = [
    ...(pushHandlerEnabled && !userImportScripts.includes(PUSH_SW_FILENAME)
      ? [PUSH_SW_FILENAME]
      : []),
    ...userImportScripts,
  ]

  const apiConfig = resolveViteApiConfig(process.env)
  const fallbackDenylistRoutes =
    apiConfig.apiPrefix === DEFAULT_API_PREFIX
      ? /^\/(?:api|health|socket\.io)(?:\/|\?|$)/
      : new RegExp(
          `^/(?:${escapeRegExp(apiConfig.apiPrefix.slice(1))}|api|health|socket\\.io)(?:/|\\?|$)`,
        )

  const defaultWorkbox: NonNullable<VitePWAOptions['workbox']> = {
    // In `prompt` mode the new worker activates when the update banner posts
    // SKIP_WAITING; without clientsClaim it never takes control of the open
    // page, so `controllerchange` never fires and the reload never happens —
    // the banner sticks on "Updating…". Claim clients so activation drives the
    // one reload in registerPWA.
    clientsClaim: true,
    // Install the worker without a serial Workbox runtime fetch on a cold visit.
    inlineWorkboxRuntime: true,
    // vite-plugin-pwa defaults this to 2 MiB; apps that bundle heavy
    // deps (e.g. a Monaco-based code editor or WebAssembly binaries) ship
    // >2 MiB assets and fail the build outright. Default 10 MiB, overridable via `pwa.maximumFileSizeToCacheInBytes`.
    maximumFileSizeToCacheInBytes: pwaConfig?.maximumFileSizeToCacheInBytes ?? 10 * 1024 * 1024,
    // Pull the shared push handler (emitted by
    // moleculePushServiceWorkerPlugin) into the generated worker —
    // generateSW ships no 'push' listener of its own, so without this a
    // delivered web-push displays nothing.
    ...(mergedImportScripts.length > 0 ? { importScripts: mergedImportScripts } : {}),
    // Precache the SHELL only: the HTML, the icons, the scripts and styles a
    // first page load runs (`pageLoadFilesPlugin`), plus any extra worker or
    // `.wasm` assets declared via `molecule.pwaPrecache` or `options.pwa.precache`.
    // Everything the router splits out (page and locale chunks) and font files are
    // fetched on demand and served from the HTTP cache; precaching them made a fresh
    // install download the whole app (249 entries, 2.2 MB, plus ~5 MB of fonts)
    // before the worker could even take control.
    globPatterns: ['**/*.{html,ico,png,svg}', 'assets/**/*.{js,css}', ...extraGlobPatterns],
    globIgnores: ['**/node_modules/**/*', launchArtwork],
    manifestTransforms: [
      (entries: PrecacheEntry[]) => ({
        manifest: entries.filter((entry) => {
          if (matchesExtraPrecache(entry.url)) return true
          if (/\.wasm$/.test(entry.url)) return false
          return !/^assets\/.*\.(?:js|mjs|css)$/.test(entry.url) || pageLoad.has(entry.url)
        }),
        warnings: [],
      }),
    ],
    // OAuth and other server routes still go to the network on document loads.
    navigateFallbackDenylist: [fallbackDenylistRoutes],
    // SvelteKit's hashed files live under _app/immutable/, and its shell is several
    // files rather than one entry: precache the ones a page load needs.
    ...(svelteKit
      ? svelteKitPrecache(
          undefined,
          extraPrecacheEntries.length || declaredPwa.precachePackageDirs.length
            ? {
                globPatterns: extraGlobPatterns,
                matchPrecache: (url) => matchesExtraPrecache(url) || pageLoad.has(url),
              }
            : undefined,
        )
      : {}),
    // No runtime API caching by default. The old rule matched every /api/ request with
    // NetworkFirst, which tried to cache SSE/streaming GETs (EventSource,
    // text/event-stream) and threw "Cache.put() encountered a network error",
    // and parked authenticated API responses in shared cache. Let /api/ pass
    // straight through to the network; packages and apps may append explicit
    // runtime caching rules for static fallback assets (such as wa-sqlite WASM).
    runtimeCaching: combinedRuntimeCaching,
  }

  const pwaStrategy = pwaConfig?.strategies ?? 'generateSW'
  const pwaOptions: Partial<VitePWAOptions> = {
    ...(pwaConfig?.strategies ? { strategies: pwaConfig.strategies } : {}),
    ...(pwaConfig?.srcDir ? { srcDir: pwaConfig.srcDir } : {}),
    ...(pwaConfig?.filename ? { filename: pwaConfig.filename } : {}),
    registerType: pwaConfig?.registerType ?? ('prompt' as const),
    // The default package owns controller changes so the first claim leaves
    // the initial page and its in-flight navigation alone.
    injectRegister: false as const,
    includeAssets: pwaConfig?.includeAssets ?? [
      'icons/*.svg',
      `!${launchArtwork}`,
      'favicon.svg',
      'og-image.svg',
    ],
    manifest: resolvedManifest,
    ...(pwaStrategy === 'injectManifest'
      ? {
          injectManifest: {
            maximumFileSizeToCacheInBytes:
              pwaConfig?.maximumFileSizeToCacheInBytes ?? 10 * 1024 * 1024,
            globPatterns: ['**/*.{html,ico,png,svg}', 'assets/**/*.{js,css}', ...extraGlobPatterns],
            globIgnores: ['**/node_modules/**/*', launchArtwork],
            ...pwaConfig?.injectManifest,
          },
        }
      : {
          workbox: {
            ...defaultWorkbox,
            ...pwaConfig?.workbox,
            ...(mergedImportScripts.length > 0 ? { importScripts: mergedImportScripts } : {}),
            runtimeCaching: combinedRuntimeCaching,
          },
        }),
  }

  // ── Dev-server host exposure: molecule sandbox vs standalone machine ──
  //
  // Inside a molecule preview container the dev server MUST be reachable
  // from outside the container (the IDE preview iframe runs on the host)
  // under whatever Host header the platform's proxy presents (IP literals,
  // internal hostnames), and it serves modules through workspace symlinks
  // that resolve outside the project root — so sandbox mode keeps
  // `host: '0.0.0.0'`, `allowedHosts: true`, and `fs.strict: false`.
  //
  // On a developer's machine those same three settings are the classic
  // LAN-exposure + DNS-rebinding + `/@fs/` arbitrary-file-read triad: any
  // peer on the network can reach the server, a rebinding domain passes the
  // Host check, and `/@fs/..` escapes the project. Standalone mode
  // therefore binds `localhost`, keeps Vite's Host allowlist (localhost
  // variants plus an env-overridable extension list), and leaves
  // `fs.strict` at Vite's protective default.
  //
  // Detection: the platform marker directory `/etc/mol` exists in every
  // molecule sandbox, and an explicit `VITE_HOST` is the operator saying
  // "bind this" — either selects sandbox behavior.
  const inMoleculeSandbox = existsSync('/etc/mol') || process.env.VITE_HOST !== undefined

  // ── Watcher hardening (sandbox only) ──
  //
  // chokidar's inotify watch is pinned to the INODE of each directory it walks. Replace a
  // directory inside the served tree (`rm -rf src` + recreate — a restore, a checkout, a
  // tool that rewrites a tree, and in a molecule sandbox the platform's own operations) and
  // that watch points at a dead inode: writes, touches and brand-new files then produce NO
  // event, chokidar reports NO error, and it never re-arms. The dev server keeps serving the
  // modules it transformed before the swap while the files on disk are current, and nothing
  // in its log says so (reproduced against vite 8.1.5 on 2026-10-16: with the app's own
  // `src/` replaced under a live server, the next edit was served as the PRE-edit module
  // forever). An executor whose edits silently stop hot-reloading then debugs its own code:
  // X1 flash-m79 lost 3.5 minutes and a 1.6-minute Playwright run to it, flash-m38 the same
  // class. A stat-based polling watcher has no inode to lose, so in a sandbox it is the
  // correct trade — the tree walked is the app's own source (`node_modules`, `.git`, `dist`
  // and `test-results` stay excluded), a few hundred stats per interval. A developer's
  // machine keeps the inotify watcher; `VITE_WATCH_POLLING=0|1` overrides either way.
  const watchPolling =
    process.env.VITE_WATCH_POLLING === undefined
      ? inMoleculeSandbox
      : process.env.VITE_WATCH_POLLING !== '0' && process.env.VITE_WATCH_POLLING !== 'false'

  // Extra Host values allowed in standalone mode, comma-separated via
  // VITE_ALLOWED_HOSTS (e.g. 'myapp.test,dev.lan'). `*` disables Host
  // checking entirely — same trust level as sandbox mode, opt-in only.
  const extraAllowedHosts = (process.env.VITE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter((host) => host.length > 0)

  const serverHost = process.env.VITE_HOST || (inMoleculeSandbox ? '0.0.0.0' : 'localhost')
  const serverAllowedHosts: string[] | true =
    inMoleculeSandbox || extraAllowedHosts.includes('*')
      ? true
      : ['localhost', '.localhost', ...extraAllowedHosts]

  // The API routes the dev server and `vite preview` both proxy.
  // The upstream proxy origin is derived separately from the browser API prefix:
  // VITE_API_PROXY_TARGET (origin) -> absolute VITE_API_URL (origin) -> http://localhost:PORT.
  const apiTarget = apiConfig.proxyTarget
  // Keep the browser's Host header for local targets so cookie-authenticated
  // writes after a page reload match Origin vs Host in the API's CSRF check.
  const isLocalApiTarget = apiConfig.isLocalTarget
  const apiProxy: Record<string, ProxyOptions> = {
    ...(apiConfig.apiPrefix !== DEFAULT_API_PREFIX
      ? { [apiConfig.apiPrefix]: { target: apiTarget, changeOrigin: !isLocalApiTarget } }
      : {}),
    '/api': { target: apiTarget, changeOrigin: !isLocalApiTarget },
    '/health': { target: apiTarget, changeOrigin: !isLocalApiTarget },
    // Realtime shares the API port at /socket.io. The API attaches its
    // socket.io server to the same HTTP server (see
    // @molecule/api-realtime-socketio deferAttach). ws: true proxies the
    // websocket upgrade.
    '/socket.io': { target: apiTarget, changeOrigin: true, ws: true },
  }

  // SvelteKit writes its pages itself and its adapter writes the site after every bundle
  // closes, so vite-plugin-pwa's HTML hooks and its service-worker step move to
  // `svelteKitStaticSite`, which runs on the site the adapter wrote: it applies the app's
  // page and site hooks, adds the manifest link, generates the worker, and makes `vite
  // preview` answer from the site as the deployed front does.
  // Without vite-plugin-pwa installed (an optional peer) the app has no web manifest or service
  // worker, and the registration and SvelteKit site steps see no PWA.
  let pwa: VitePluginPWAAPI | undefined
  const pwaPlugins =
    pwaEnabled && vitePwa
      ? svelteKit
        ? svelteKitPwaPlugins(vitePwa.VitePWA(pwaOptions))
        : vitePwa.VitePWA(pwaOptions)
      : []
  const devSwCleanupPlugins =
    pwaEnabled && vitePwa
      ? [
          devServiceWorkerCleanupPlugin(pwaConfig?.filename),
          ...(resolvedManifest !== false ? [devManifestPlugin(resolvedManifest)] : []),
        ]
      : []

  // Origin-isolate this app so a buggy/looping build can't freeze the IDE that
  // previews it. The IDE and this dev server are the same site (localhost/
  // 127.0.0.1), which by default puts them in the same browser renderer
  // process — `Origin-Agent-Cluster: ?1` gives this origin its own agent
  // cluster (separate event loop), isolating the app's main thread from the
  // IDE's. Set on both servers: a browser ignores an origin whose value is
  // inconsistent. Harmless when the app runs standalone.
  const isolation = { 'Origin-Agent-Cluster': '?1' }

  return {
    ...(appPackageVersion
      ? { define: { 'globalThis.__MOLECULE_APP_VERSION__': JSON.stringify(appPackageVersion) } }
      : {}),
    plugins: [
      // Before the framework's `tailwindcss()`: the stylesheet it compiles gets the classes of the app's class-map calls.
      classMapCandidatesPlugin({ moleculeDir, packages: declaredMoleculePackages }),
      ...options.plugins,
      pwaPlugins,
      ...devSwCleanupPlugins,
      ...(registerPwaEnabled
        ? [pwaRegistrationPlugin(Boolean(svelteKit), (api) => (pwa = api), registerPwaOptions)]
        : []),
      // SvelteKit precaches its own shell (`svelteKitPrecache`), but still uses
      // `pageLoadFilesPlugin` with `includeShell: false` when installed packages declare
      // `molecule.pwaPrecache` so dynamically imported provider chunks are precached too.
      ...(pwaEnabled &&
      (!svelteKit || declaredPwa.precachePackageDirs.length > 0 || pwaConfig?.precacheAppChunks)
        ? [
            pageLoadFilesPlugin(pageLoad, {
              includeShell: !svelteKit,
              includeDynamicImports: Boolean(pwaConfig?.precacheAppChunks),
              precachePackageDirs: declaredPwa.precachePackageDirs,
              runtimeCachePatterns: declaredPwa.runtimeCaching.map(
                (rule) => new RegExp(rule.urlPattern),
              ),
            }),
          ]
        : []),
      ...(pushHandlerEnabled ? [moleculePushServiceWorkerPlugin(pushHandlerOptions)] : []),
      // release-notes.json + the build-time stamp behind the update banner's
      // one-line summary of what a waiting update brings.
      ...(releaseNotesEnabled ? [releaseNotesPlugin()] : []),
      rootRelativeAssetsPlugin(),
      apiBaseUrlNormalizePlugin(),
      // @molecule dist files without the maps that name src files a package does not ship.
      moleculeDistWithoutSourcemap(),
      ...(svelteKit
        ? [
            svelteKitStaticSite({
              ...svelteKit,
              pwa: () => pwa,
              previewPassThrough: Object.keys(apiProxy),
            }),
          ]
        : []),
    ],
    // Vite's default cacheDir (node_modules/.vite) resolves THROUGH a
    // workspace-symlinked node_modules to a cache shared by every app on the
    // machine — concurrent dev servers with different optimizeDeps configs
    // thrash/corrupt it. VITE_CACHE_DIR gives each app/test run its own.
    ...(process.env.VITE_CACHE_DIR ? { cacheDir: process.env.VITE_CACHE_DIR } : {}),
    resolve: {
      // External file links need package-relative vendor resolution from their
      // own npm prefix. Keep the existing logical paths for one-prefix installs.
      preserveSymlinks: externalWorkspaces.size === 0,
      // One module identity per @molecule package. `preserveSymlinks` keeps the
      // path each importer used, so the same install reached two ways — a
      // `node_modules/node_modules` self-link, a nested copy, a bind-mounted
      // workspace — becomes TWO module instances, and bond state is per module:
      // `setProvider()` in the app's copy is invisible to `getQueryClient()` in
      // the other ("No provider bonded" right after a setup that ran), and React
      // contexts duplicate the same way. Dedupe resolves every listed package
      // from the project root through Vite's ordinary package resolution, so
      // `exports` maps, conditions and subpaths still apply (unlike an alias
      // that rewrites the specifier to a directory). Every installed @molecule
      // package is listed, not a hand-picked few: which one an app's bond
      // packages import varies per app. The framework's own runtime packages
      // are deduped the same way (FRAMEWORK_RUNTIME_PACKAGES). React keeps an
      // absolute alias below — dedupe alone did not stop an app-local React copy.
      dedupe: [...FRAMEWORK_RUNTIME_PACKAGES, ...moleculePackages],
      alias: singleReactAliases(appRoot),
    },
    optimizeDeps: {
      // Locale bond packages are pre-bundled (see above) — exclude wins over
      // include in Vite, so they are filtered OUT of the exclusion list.
      exclude: moleculePackages.filter((name) => !isLocaleBondPackage(name)),
      // CJS-only transitive deps that ESM importers (i18next, etc.) pull
      // in. Vite's auto-discovery sometimes misses these inside excluded
      // workspace packages, surfacing as "does not provide an export
      // named 'default'" runtime errors. Force-include them so vite
      // pre-bundles with proper CJS→ESM interop. Only installed ones are
      // listed, so an app without React lists none of React's.
      include: [
        ...[
          // The app's declared pure-data locale bond packages (see above).
          ...localePackages,
          // react / react-dom are CJS proxy modules (`module.exports =
          // require('./cjs/...')`); vite 8's optimizer needs them listed
          // explicitly to expose named exports like `createRoot` to the
          // excluded (@molecule/*) packages that import them.
          'react',
          'react-dom',
          'react-dom/client',
          'react/jsx-runtime',
          'react/jsx-dev-runtime',
          'html-parse-stringify',
          'use-sync-external-store',
          'use-sync-external-store/shim',
          'use-sync-external-store/shim/with-selector',
          // Per-package CJS deps that each @molecule/* package declares
          // via its own `molecule.viteOptimizeInclude` field. Aggregated
          // above. New offenders should be declared on the OWNING package
          // (the one that depends on the CJS library) so the fix lands in
          // the same commit as the dep — not added to this hardcoded list.
          ...declaredOptimizeIncludes,
        ].filter((spec) => localePackages.includes(spec) || isInstalled(spec, appRoot)),
        ...linkedOptimizeIncludes,
      ],
    },
    // `vite preview` serves the production bundle (dist/) with the same API routes as the
    // dev server, so a production-only bug can be tested before a deploy (X1 flash-m42 found
    // one only on the deployed URL: "vite preview has no API proxy").
    preview: {
      port: parseInt(process.env.VITE_PREVIEW_PORT || '4173'),
      host: serverHost,
      allowedHosts: serverAllowedHosts,
      headers: isolation,
      proxy: apiProxy,
    },
    server: {
      port: parseInt(process.env.VITE_PORT || '3000'),
      host: serverHost,
      allowedHosts: serverAllowedHosts,
      open:
        process.env.VITE_OPEN === 'true' ||
        (process.env.VITE_OPEN !== 'false' &&
          process.env.BROWSER !== 'none' &&
          !process.env.CI &&
          !inMoleculeSandbox &&
          !(process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)),
      headers: isolation,
      // Sandbox-only: `fs.strict: false` lets the dev server serve modules
      // through workspace symlinks that resolve outside the project root.
      // Standalone keeps Vite's default (strict), which confines /@fs/ to
      // the project root + workspace — see the host-exposure block above.
      ...(inMoleculeSandbox
        ? { fs: { strict: false } }
        : externalWorkspaces.size
          ? { fs: { allow: [searchForWorkspaceRoot(appRoot), ...externalWorkspaces] } }
          : {}),
      // Sandbox-only, for the same reason: a replaced directory cannot kill a
      // stat-based watcher (see the watcher-hardening block above).
      ...(watchPolling ? { watch: { usePolling: true, interval: 500, binaryInterval: 1000 } } : {}),
      proxy: apiProxy,
      warmup: { clientFiles: options.warmup ?? REACT_WARMUP },
    },
    build: {
      outDir: 'dist',
      // A full-stack SPA shell (UI framework, router, i18n, and Molecule UI/query primitives)
      // lands around 600-700 kB uncompressed (~180 kB gzipped) before route-level splitting.
      // Raise Vite's 500 kB warning default so fresh scaffolds build cleanly without spurious
      // chunk-size warnings.
      chunkSizeWarningLimit: 1000,
      // Never ship public production sourcemaps by default (avoids exposing raw client source
      // via dist/*.map); set VITE_SOURCEMAP=true to opt in during debugging.
      sourcemap: process.env.VITE_SOURCEMAP === 'true',
      // Rolldown's chunk placement must not reorder ESM initialization. A shared context's
      // initializer can otherwise be called before its chunk assigns it, leaving a build
      // that succeeds and then throws on page load. Older Vite versions use Rollup.
      ...(Number(viteVersion.split('.')[0]) >= 8
        ? { rolldownOptions: { output: { strictExecutionOrder: true } } }
        : {}),
    },
    envPrefix: 'VITE_',
    test: {
      // Playwright owns `e2e/` (every scaffold's playwright.config.ts sets
      // testDir './e2e'), and its *.spec.ts files match vitest's default
      // include — so without this, `npm test` (vitest run) collects them and
      // each fails with "Playwright Test did not expect test.describe() to be
      // called here". `exclude` REPLACES vitest's defaults, so those are
      // re-listed here rather than lost.
      exclude: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/e2e/**'],
      // Vitest's own default, stated: vite-plugin-solid switches a Solid app's tests
      // to jsdom otherwise, which no scaffold installs. A test file that needs a DOM
      // names its environment in a `@vitest-environment` comment.
      environment: 'node',
      // Give DOM/component tests headroom over Vitest's 5s default when mlcl check runs
      // sibling API tests, typecheck, and builds concurrently on small 2-vCPU sandboxes.
      testTimeout: 15_000,
      // An app with no unit tests yet passes a plain `vitest run`; a run that names files still
      // fails when none match.
      passWithNoTests: passWithNoTestFiles,
      // The setup a declared framework binding needs for its component tests
      // (@molecule/app-vue's event timing), from its package.json.
      ...(testSetupFiles.length ? { setupFiles: testSetupFiles } : {}),
      // A test resolves @molecule packages the way the build does. Left external, Node
      // loads each one from its real path and takes the framework from whatever
      // node_modules sits beside it (a workspace's nested install, a linked package's own
      // copy), so `resolve.dedupe` and the React alias above never apply and a hook or an
      // injection reads another copy's state ("Invalid hook call"). `preserveSymlinks` keeps
      // the path an app reached the package through, so a linked package matches as well.
      server: { deps: { inline: [/[\\/]node_modules[\\/]@molecule[\\/]/] } },
    },
  }
}

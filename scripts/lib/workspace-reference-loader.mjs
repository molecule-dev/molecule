/**
 * Node `--import` loader for native backend parity reference scripts.
 *
 * Native backend tests (`java`, `csharp`, `elixir`, `php`, `ruby`) run small
 * `.mjs` reference scripts against published `@molecule/api-*` tarballs
 * installed in `<lang>/reference/node_modules/`. During a pre-publish window
 * (after `chore: version packages` bumps a synced data/catalog package ahead of
 * npm, before OIDC publish completes), those tarballs still hold the previous
 * published version while the backend's synced catalogs already carry the new
 * workspace version.
 *
 * When this loader is active (`NODE_OPTIONS="--import=.../workspace-reference-loader.mjs"`),
 * ONLY synced catalog `@molecule/api-*` packages (e.g. `@molecule/api-resource-ai-models`,
 * `@molecule/api-agent-runtime-pi`, `@molecule/api-locales-*`, etc.) whose committed
 * workspace `package.json` version is strictly greater than the installed
 * `reference/node_modules/` tarball (or carrying an unconsumed changeset) are resolved
 * from the workspace's `src/` via Node's native TypeScript execution, while bare
 * dependencies resolve first from the caller's `reference/node_modules/` (preserving
 * shared singletons like `@molecule/api-bond`) and fall back to workspace resolution.
 *
 * Behavioral runtime packages (such as `@molecule/api-resource-device`, `@molecule/api-resource`,
 * `@molecule/api-utilities-validation`, `@molecule/api-middleware-body-parser-express`) are NOT
 * overlaid: each backend explicitly pins and implements the published npm version declared in its
 * `<lang>/reference/package.json` until that backend ports the newer behavioral release.
 *
 * @module
 */
import { existsSync, globSync, readFileSync } from 'node:fs'
import { isBuiltin, registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/
const CHANGESET_PKG_RE = /^['"]?(@molecule\/api-[a-z0-9-]+)['"]?\s*:\s*(?:major|minor|patch)\s*$/gm

/**
 * Synced data/catalog `@molecule/api-*` packages whose static data is mirrored directly from
 * workspace `packages/api/**` into native backends by `<lang>/scripts/sync-*.mjs`.
 */
export const SYNCED_CATALOG_PACKAGES = new Set([
  '@molecule/api-resource-ai-models',
  '@molecule/api-agent-runtime-pi',
  '@molecule/api-secrets',
  '@molecule/api-ci-github-actions',
  '@molecule/api-email-templates',
  '@molecule/api-utilities-payroll-tax-us',
  '@molecule/api-translation-llm',
])

/**
 * Whether `pkgName` is eligible for pre-publish workspace overlay during native backend tests.
 *
 * @param pkgName - Scoped `@molecule/api-*` package name.
 * @param [extraPackages] - Optional additional package names (e.g. from env override).
 * @returns True if the package is a synced catalog package eligible for overlay.
 */
export function isOverlayEligiblePackage(pkgName, extraPackages = null) {
  if (SYNCED_CATALOG_PACKAGES.has(pkgName) || pkgName.startsWith('@molecule/api-locales-')) {
    return true
  }
  return Boolean(extraPackages && extraPackages.has(pkgName))
}

/**
 * Collect `@molecule/api-*` packages that currently have an unconsumed `.changeset/*.md` entry.
 *
 * @param root - Repository root directory.
 * @returns Package names with unreleased changesets.
 */
export function scanPendingChangesetPackages(root = ROOT) {
  const pending = new Set()
  const dir = join(root, '.changeset')
  if (!existsSync(dir)) return pending
  for (const rel of globSync('*.md', { cwd: dir })) {
    if (rel.toLowerCase() === 'readme.md') continue
    const content = readFileSync(join(dir, rel), 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
    if (!fm) continue
    CHANGESET_PKG_RE.lastIndex = 0
    for (let match = CHANGESET_PKG_RE.exec(fm[1]); match; match = CHANGESET_PKG_RE.exec(fm[1])) {
      pending.add(match[1])
    }
  }
  return pending
}

/**
 * Parse a strict `major.minor.patch` version into a numeric tuple.
 *
 * @param version - Candidate version string.
 * @returns Numeric tuple, or null if not exact semver.
 */
export function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/**
 * Compare two strict semver strings (`a > b` => `1`, `a === b` => `0`, `a < b` => `-1`).
 *
 * @param a - First version.
 * @param b - Second version.
 * @returns Comparison result.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

/**
 * Index all `@molecule/api-*` workspace packages under `root`.
 *
 * @param root - Repository root directory.
 * @returns Map of package name to workspace metadata.
 */
export function scanWorkspacePackages(root = ROOT) {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const patterns = (rootPkg.workspaces ?? [])
    .filter((pattern) => pattern.startsWith('packages/api/'))
    .map((pattern) => `${pattern}/package.json`)
  const map = new Map()
  for (const relManifest of globSync(patterns, { cwd: root })) {
    const absManifest = join(root, relManifest)
    const pkg = JSON.parse(readFileSync(absManifest, 'utf8'))
    if (typeof pkg.name !== 'string' || !pkg.name.startsWith('@molecule/api-')) continue
    const dir = dirname(absManifest)
    const dirUrl = pathToFileURL(dir).href.replace(/\/?$/, '/')
    map.set(pkg.name, {
      dir,
      dirUrl,
      version: pkg.version,
      exports: pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {},
    })
  }
  return map
}

/**
 * Split a scoped package specifier into `{ pkgName, subpath }`.
 *
 * @param specifier - Bare module specifier.
 * @returns Parsed package name and subpath, or null if not an API package.
 */
function parseApiSpecifier(specifier) {
  if (!specifier.startsWith('@molecule/api-')) return null
  const parts = specifier.split('/')
  if (parts.length < 2) return null
  const pkgName = `${parts[0]}/${parts[1]}`
  const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.'
  return { pkgName, subpath }
}

/**
 * Read the installed version of `pkgName` from the resolved file URL inside `node_modules`.
 *
 * @param resolvedUrl - `file://` URL returned by Node's default resolver.
 * @param pkgName - Scoped package name (`@molecule/api-*`).
 * @returns Installed package version, or null if not inside `node_modules`.
 */
function readInstalledVersion(resolvedUrl, pkgName) {
  if (!resolvedUrl.startsWith('file:')) return null
  const marker = `/node_modules/${pkgName}/`
  const filePath = fileURLToPath(resolvedUrl)
  const idx = filePath.lastIndexOf(marker)
  if (idx === -1) return null
  const pkgJsonPath = join(filePath.slice(0, idx + marker.length), 'package.json')
  if (!existsSync(pkgJsonPath)) return null
  try {
    return JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version ?? null
  } catch (_error) {
    // Unreadable or non-JSON package.json means we cannot verify an installed version; leave Node's resolution untouched.
    return null
  }
}

/**
 * Resolve the TypeScript source entry inside `workspace` for `subpath`.
 *
 * @param workspace - Workspace package metadata.
 * @param subpath - Export subpath (`'.'` or `'./foo'`).
 * @returns Absolute path to `.ts` entry file, or null if missing.
 */
function resolveWorkspaceEntry(workspace, subpath) {
  if (subpath === '.') {
    const indexTs = join(workspace.dir, 'src', 'index.ts')
    return existsSync(indexTs) ? indexTs : null
  }
  const exp = workspace.exports[subpath]
  const distRel =
    typeof exp === 'string'
      ? exp
      : exp && typeof exp === 'object' && typeof exp.import === 'string'
        ? exp.import
        : exp && typeof exp === 'object' && typeof exp.default === 'string'
          ? exp.default
          : null
  if (distRel && distRel.startsWith('./dist/') && distRel.endsWith('.js')) {
    const candidate = join(workspace.dir, 'src', distRel.slice('./dist/'.length, -3) + '.ts')
    if (existsSync(candidate)) return candidate
  }
  const direct = join(workspace.dir, 'src', `${subpath.slice(2)}.ts`)
  if (existsSync(direct)) return direct
  const nested = join(workspace.dir, 'src', subpath.slice(2), 'index.ts')
  return existsSync(nested) ? nested : null
}

/**
 * Resolve a relative `.js` specifier inside an overlaid workspace `src/` tree to its `.ts` file.
 *
 * @param specifier - Relative specifier (`./...` or `../...`).
 * @param parentURL - File URL of the importing `.ts` module.
 * @returns File URL of the resolved `.ts` target, or null to fall back.
 */
function resolveRelativeTs(specifier, parentURL) {
  if (!specifier.endsWith('.js')) return null
  const parentDir = dirname(fileURLToPath(parentURL))
  const withoutExt = resolve(parentDir, specifier.slice(0, -3))
  const tsFile = `${withoutExt}.ts`
  if (existsSync(tsFile)) return pathToFileURL(tsFile).href
  const tsxFile = `${withoutExt}.tsx`
  if (existsSync(tsxFile)) return pathToFileURL(tsxFile).href
  const indexTs = join(withoutExt, 'index.ts')
  if (existsSync(indexTs)) return pathToFileURL(indexTs).href
  return null
}

/**
 * Build Node `registerHooks` callbacks for overlaying workspace-ahead API packages.
 *
 * @param options - Optional repository root override for tests.
 * @returns Hook callbacks suitable for `module.registerHooks`.
 */
export function createWorkspaceOverlayHooks({ root = ROOT, extraPackages = null } = {}) {
  const packages = scanWorkspacePackages(root)
  const pendingChangesets = scanPendingChangesetPackages(root)
  const envExtra = (process.env.MOLECULE_WORKSPACE_OVERLAY_PACKAGES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const extraSet =
    extraPackages || envExtra.length ? new Set([...(extraPackages ?? []), ...envExtra]) : null
  const rootUrl = pathToFileURL(resolve(root)).href.replace(/\/?$/, '/')
  const packagesUrl = `${rootUrl}packages/`
  /** Maps overlaid workspace `dirUrl` -> original caller `parentURL` inside `<lang>/reference/`. */
  const overlaidRefParents = new Map()

  /**
   * Find the overlaid workspace root owning `parentURL`, if any.
   *
   * @param parentURL - Importer URL.
   * @returns Original reference caller `parentURL`, or null.
   */
  function findRefParent(parentURL) {
    for (const [dirUrl, refParent] of overlaidRefParents) {
      if (parentURL.startsWith(dirUrl)) return refParent
    }
    return null
  }

  /**
   * Resolve a module specifier, overlaying workspace-ahead synced catalog `@molecule/api-*` packages.
   *
   * @param specifier - Requested module specifier.
   * @param context - Node resolution context.
   * @param next - Next resolver in the hook chain.
   * @returns Resolved module metadata.
   */
  function resolveHook(specifier, context, next) {
    const parentURL = context.parentURL
    if (!parentURL || !parentURL.startsWith(rootUrl) || isBuiltin(specifier)) {
      return next(specifier, context)
    }

    // Case 1: Inside an overlaid workspace package's `src/` tree.
    const refParentURL = findRefParent(parentURL)
    if (refParentURL) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const tsUrl = resolveRelativeTs(specifier, parentURL)
        if (tsUrl) return { url: tsUrl, shortCircuit: true }
        return next(specifier, context)
      }
      // Re-resolve bare dependencies from the reference caller's `node_modules`
      // (preserving singletons such as `@molecule/api-bond`), recursively overlaying
      // if that dependency is also an eligible synced catalog package. Fall back to
      // the workspace package's own `node_modules` if a newly added third-party
      // dependency is not yet installed in `<lang>/reference/node_modules`.
      try {
        return resolveHook(specifier, { ...context, parentURL: refParentURL }, next)
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'ERR_MODULE_NOT_FOUND') {
          return next(specifier, context)
        }
        throw error
      }
    }

    // Never alter resolution inside `packages/` itself (only backend reference trees).
    if (parentURL.startsWith(packagesUrl)) {
      return next(specifier, context)
    }

    // Case 2: Backend reference script importing `@molecule/api-*`.
    const parsed = parseApiSpecifier(specifier)
    if (!parsed || !isOverlayEligiblePackage(parsed.pkgName, extraSet)) {
      return next(specifier, context)
    }
    const workspace = packages.get(parsed.pkgName)
    if (!workspace) return next(specifier, context)

    const resolved = next(specifier, context)
    const installedVersion = resolved?.url
      ? readInstalledVersion(resolved.url, parsed.pkgName)
      : null
    const aheadOfNpm =
      installedVersion !== null &&
      (compareSemver(workspace.version, installedVersion) > 0 ||
        pendingChangesets.has(parsed.pkgName))
    if (!aheadOfNpm) {
      return resolved
    }

    const tsEntry = resolveWorkspaceEntry(workspace, parsed.subpath)
    if (!tsEntry) return resolved

    overlaidRefParents.set(workspace.dirUrl, parentURL)
    return { url: pathToFileURL(tsEntry).href, shortCircuit: true }
  }

  return { resolve: resolveHook }
}

if (
  typeof registerHooks === 'function' &&
  process.env.MOLECULE_DISABLE_WORKSPACE_REFERENCE_LOADER !== '1'
) {
  registerHooks(createWorkspaceOverlayHooks())
}

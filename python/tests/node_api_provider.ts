import { existsSync, globSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

interface WorkspacePackage {
  dir: string
  version: string
  dependencies: string[]
  exports: Record<string, unknown>
}

/** Index all workspace `@molecule/api-*` packages under `repoRoot`. */
function scanApiWorkspaces(repoRoot: string): Map<string, WorkspacePackage> {
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    workspaces?: string[]
  }
  const patterns = (rootPkg.workspaces ?? [])
    .filter((p) => p.startsWith('packages/api/'))
    .map((p) => `${p}/package.json`)
  const map = new Map<string, WorkspacePackage>()
  for (const rel of globSync(patterns, { cwd: repoRoot })) {
    const abs = join(repoRoot, rel)
    const pkg = JSON.parse(readFileSync(abs, 'utf8')) as {
      name?: string
      version?: string
      dependencies?: Record<string, string>
      exports?: Record<string, unknown>
    }
    if (pkg.name?.startsWith('@molecule/api-') && pkg.version) {
      map.set(pkg.name, {
        dir: dirname(abs),
        version: pkg.version,
        dependencies: Object.keys(pkg.dependencies ?? {}).filter(
          (d) => !d.startsWith('@molecule/'),
        ),
        exports: pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {},
      })
    }
  }
  return map
}

/** Resolve a workspace package export subpath to its TypeScript entry file. */
function resolveWorkspaceTsEntry(pkg: WorkspacePackage, subpath: string): string | null {
  if (subpath === '.') {
    const indexTs = join(pkg.dir, 'src', 'index.ts')
    return existsSync(indexTs) ? indexTs : null
  }
  const exp = pkg.exports[subpath]
  const distRel =
    typeof exp === 'string'
      ? exp
      : exp && typeof exp === 'object' && typeof (exp as { import?: unknown }).import === 'string'
        ? (exp as { import: string }).import
        : exp &&
            typeof exp === 'object' &&
            typeof (exp as { default?: unknown }).default === 'string'
          ? (exp as { default: string }).default
          : null
  if (distRel && distRel.startsWith('./dist/') && distRel.endsWith('.js')) {
    const candidate = join(pkg.dir, 'src', distRel.slice('./dist/'.length, -3) + '.ts')
    if (existsSync(candidate)) return candidate
  }
  const direct = join(pkg.dir, 'src', `${subpath.slice(2)}.ts`)
  if (existsSync(direct)) return direct
  const nested = join(pkg.dir, 'src', subpath.slice(2), 'index.ts')
  return existsSync(nested) ? nested : null
}

/** Read the installed version of `pkgName` from a resolved `node_modules` URL. */
function installedPackageVersion(resolvedUrl: string, pkgName: string): string | null {
  if (!resolvedUrl.startsWith('file:')) return null
  const marker = `/node_modules/${pkgName}/`
  const filePath = fileURLToPath(resolvedUrl)
  const idx = filePath.lastIndexOf(marker)
  if (idx === -1) return null
  const pkgPath = join(filePath.slice(0, idx + marker.length), 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    return (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }).version ?? null
  } catch (_error) {
    // Unreadable or non-JSON package.json means we cannot compare versions; leave fixture resolution intact.
    return null
  }
}

/** Import the original provider with its pinned dependencies in an isolated npm fixture. */
export async function loadApiProvider(
  packagePath: string,
  fixturePaths: readonly string[],
  entry = 'index',
): Promise<Record<string, unknown>> {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const apiRoot = new URL('../../packages/api/', import.meta.url)
  const parents = fixturePaths.map((file) => pathToFileURL(file).href)
  const apiWorkspaces = scanApiWorkspaces(repoRoot)
  registerHooks({
    resolve(name, context, next) {
      if (name.startsWith('@molecule/api-database-duckdb/') && name.endsWith('.js')) {
        const file = name.split('/').at(-1)!.replace(/\.js$/, '.ts')
        return {
          shortCircuit: true,
          url: new URL(`bonds/database/duckdb/src/${file}`, apiRoot).href,
        }
      }
      if (
        name.startsWith('.') &&
        name.endsWith('.js') &&
        context.parentURL?.startsWith('file:') &&
        !context.parentURL.includes('/node_modules/')
      ) {
        const location = new URL(name.replace(/\.js$/, '.ts'), context.parentURL)
        if (existsSync(location)) return { shortCircuit: true, url: location.href }
      }
      if (
        !name.startsWith('.') &&
        !name.includes(':') &&
        !context.parentURL?.includes('/node_modules/')
      ) {
        // When a local workspace provider imports a sibling @molecule/api-* package whose
        // workspace version is ahead of the isolated npm fixture (e.g. during a pre-publish
        // release window), resolve the sibling from its local TypeScript source so newly added
        // exports stay available to the workspace provider under test.
        let siblingPkgName: string | null = null
        let siblingSubpath = '.'
        if (name.startsWith('@molecule/api-')) {
          const parts = name.split('/')
          siblingPkgName = `${parts[0]}/${parts[1]}`
          siblingSubpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.'
        }
        const siblingWs = siblingPkgName ? apiWorkspaces.get(siblingPkgName) : undefined
        const canOverlaySibling = (ws: WorkspacePackage): boolean =>
          ws.dependencies.every((dep) =>
            parents.some((parentURL) => {
              try {
                next(dep, { ...context, parentURL })
                return true
              } catch (_error) {
                // Missing third-party dep in this fixture parent; try remaining parents.
                return false
              }
            }),
          )
        for (const parentURL of parents) {
          try {
            const resolved = next(name, { ...context, parentURL })
            if (siblingWs && siblingPkgName && resolved?.url) {
              const installed = installedPackageVersion(resolved.url, siblingPkgName)
              if (installed && installed !== siblingWs.version && canOverlaySibling(siblingWs)) {
                const wsEntry = resolveWorkspaceTsEntry(siblingWs, siblingSubpath)
                if (wsEntry) {
                  return { shortCircuit: true, url: pathToFileURL(wsEntry).href }
                }
              }
            }
            return resolved
          } catch (error) {
            if (!(
              error instanceof Error &&
              'code' in error &&
              error.code === 'ERR_MODULE_NOT_FOUND'
            )) {
              throw error
            }
          }
        }
        if (siblingWs && canOverlaySibling(siblingWs)) {
          const wsEntry = resolveWorkspaceTsEntry(siblingWs, siblingSubpath)
          if (wsEntry) {
            return { shortCircuit: true, url: pathToFileURL(wsEntry).href }
          }
        }
      }
      return next(name, context)
    },
  })
  return import(new URL(`${packagePath}/src/${entry}.ts`, apiRoot).href)
}

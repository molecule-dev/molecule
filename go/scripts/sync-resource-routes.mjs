/** Record HTTP methods and paths from TypeScript's resource routers. */

import { readdir, readFile } from 'node:fs/promises'
import { syncData } from './sync-data.mjs'

const source = new URL('../../packages/api/resources/', import.meta.url)
const entries = await readdir(source, { withFileTypes: true })
const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
const contracts = []

async function readOptional(url) {
  try {
    return await readFile(url, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

async function loadRoutes(directory) {
  const routesFile = new URL(`${directory}/src/routes.ts`, source)
  const contents = await readOptional(routesFile)
  if (!contents) return []
  if (/^export const routes\s*=/m.test(contents)) return (await import(routesFile)).routes

  // The imperative routers register local paths. Their package examples
  // document the base path expected when an application mounts the router.
  const index = await readFile(new URL(`${directory}/src/index.ts`, source), 'utf8')
  const mount = await readFile(new URL(`${directory}/src/mount.ts`, source), 'utf8')
  const example = index.match(/(?:router|app)\.use\(\s*(['"])(\/[^'"]*)\1,\s*create\w+Router\(/)
  const declared = [
    ...mount.matchAll(/^[\t ]+router\.(get|post|put|patch|delete|head|options)\(/gm),
  ]
  const literals = [
    ...mount.matchAll(
      /^[\t ]+router\.(get|post|put|patch|delete|head|options)\(\s*(['"])(\/[^'"]*)\2,/gm,
    ),
  ]
  if (!example || declared.length === 0 || declared.length !== literals.length) {
    throw new Error(`Could not read mounted route contracts for ${directory}`)
  }
  const base = example[2].replace(/^\/api(?=\/)/, '')
  return literals.map(([, method, , path]) => ({ method, path: base + (path === '/' ? '' : path) }))
}

for (const directory of directories.sort()) {
  const routes = await loadRoutes(directory)
  const metadata = JSON.parse(await readFile(new URL(`${directory}/package.json`, source), 'utf8'))
  if (!Array.isArray(routes)) {
    throw new Error(`Invalid declared routes for ${metadata.name}`)
  }
  for (const { method, path } of routes) {
    if (!/^[a-z]+$/.test(method) || !/^\/\S+$/.test(path)) {
      throw new Error(`Invalid HTTP contract in ${metadata.name}`)
    }
    contracts.push(`${metadata.name}\t${method.toUpperCase()}\t${path}`)
  }
}
await syncData(
  new URL('../app/testdata/typescript-routes.txt', import.meta.url),
  contracts.join('\n') + '\n',
)

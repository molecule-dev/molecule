import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL, URL } from 'node:url'

/** Import the original provider with its pinned dependencies in an isolated npm fixture. */
export async function loadApiProvider(
  packagePath: string,
  fixturePaths: readonly string[],
  entry = 'index',
): Promise<Record<string, unknown>> {
  const apiRoot = new URL('../../packages/api/', import.meta.url)
  const parents = fixturePaths.map((file) => pathToFileURL(file).href)
  registerHooks({
    resolve(name, context, next) {
      if (name.startsWith('@molecule/api-database-duckdb/') && name.endsWith('.js')) {
        const file = name.split('/').at(-1).replace(/\.js$/, '.ts')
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
        for (const parentURL of parents) {
          try {
            return next(name, { ...context, parentURL })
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
      }
      return next(name, context)
    },
  })
  return import(new URL(`${packagePath}/src/${entry}.ts`, apiRoot).href)
}

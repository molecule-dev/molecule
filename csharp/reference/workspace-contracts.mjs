import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

// Execute the merged workspace sources in addition to the npm comparison. Keep
// package imports on the same lockfile as every other reference program.
function source(path, local = {}) {
  const ts = readFileSync(new URL('../../packages/api/' + path, import.meta.url), 'utf8')
  const js = stripTypeScriptTypes(ts)
    .replace(/(?:^|\n)[ \t]*\/\*\*[\s\S]*?\*\//g, '\n')
    .replace(
      /from '([^']+)'/g,
      (_, name) => "from '" + (local[name] ?? import.meta.resolve(name)) + "'",
    )
  return 'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
}
export const { provider } = await import(source('bonds/rate-limit/memory/src/provider.ts'))
export const { isUuid } = await import(source('utilities/validation/src/isUuid.ts'))
export const { rateLimitResourceRoute } = await import(
  source('infrastructure/resource/src/route-rate-limit.ts', {
    './route-helpers.js': source('infrastructure/resource/src/route-helpers.ts'),
  })
)

/** The .NET build embeds these same TS-generated catalogs. Keep one source of truth. */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

for (const name of ['ai-models', 'locales', 'email-templates', 'ci-workflows']) {
  const script = fileURLToPath(new URL(`../../rust/scripts/sync-${name}.mjs`, import.meta.url))
  execFileSync(process.execPath, [script, ...process.argv.slice(2)], { stdio: 'inherit' })
}

// The Go generator extracts both literal resource declarations and mounted routers.
// ResourceLinkTests compare these routes with the actual ASP.NET Core endpoints.
const routes = fileURLToPath(new URL('../../go/scripts/sync-resource-routes.mjs', import.meta.url))
execFileSync(process.execPath, [routes, ...process.argv.slice(2)], { stdio: 'inherit' })

// Regenerate utility cases independently so a new TypeScript contract can land
// before the Rust implementation and its fixture have been updated.
await import('./sync-utility-contracts.mjs')

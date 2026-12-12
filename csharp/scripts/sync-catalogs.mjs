/** The .NET build embeds these same TS-generated catalogs. Keep one source of truth. */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

for (const name of [
  'ai-models',
  'locales',
  'email-templates',
  'ci-workflows',
  'utility-contracts',
]) {
  const script = fileURLToPath(new URL(`../../rust/scripts/sync-${name}.mjs`, import.meta.url))
  execFileSync(process.execPath, [script, ...process.argv.slice(2)], { stdio: 'inherit' })
}

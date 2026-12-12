/** Run the shared TS reference generators before packaging their language-neutral cases. */
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

import { sync } from './lib/catalog.mjs'

const rust = new URL('../../rust/', import.meta.url)
for (const [generator, fixture, target] of [
  ['utility-contracts', 'utilities/data/contract.json', 'utility-contracts.json'],
  ['payroll-tax-fixture', 'payroll-tax-us/tests/typescript-fixture.json', 'payroll-tax.json'],
]) {
  const script = fileURLToPath(new URL(`scripts/sync-${generator}.mjs`, rust))
  // A stale shared fixture is an error even in write mode. Never modify another runtime's files.
  execFileSync(process.execPath, [script, '--check'], { stdio: 'inherit' })
  await sync(target, JSON.parse(await readFile(new URL('crates/' + fixture, rust), 'utf8')))
}

// Export the same published tax tables as the canonical utility. Private state
// tables are verified by running the cross-language withholding matrix.
const payroll = new URL('../../packages/api/utilities/payroll-tax-us/src/', import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(payroll.href) && /^\.\/[^/]+\.js$/.test(specifier)) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
try {
  const { FEDERAL_BRACKETS, FEDERAL_STANDARD_DEDUCTION, PERIODS_PER_YEAR } = await import(
    new URL('federal.ts', payroll)
  )
  const { ADDITIONAL_MEDICARE_FILING_THRESHOLD_CENTS } = await import(new URL('fica.ts', payroll))
  await sync('../packages/payroll-tax-us/data/payroll-tables.json', {
    FEDERAL_BRACKETS,
    FEDERAL_STANDARD_DEDUCTION,
    PERIODS_PER_YEAR,
    ADDITIONAL_MEDICARE_FILING_THRESHOLD_CENTS,
  })
} finally {
  hooks.deregister()
}

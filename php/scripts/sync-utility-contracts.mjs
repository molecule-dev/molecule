/** Run the shared TS reference generators before packaging their language-neutral cases. */
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile, copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

import { sync } from './lib/catalog.mjs'

const rust = new URL('../../rust/', import.meta.url)
// Run the shared generator against current TS without writing another runtime's fixtures.
const temp = await mkdtemp(join(tmpdir(), 'php-utility-'))
try {
  const script = join(temp, 'rust/scripts/sync-utility-contracts.mjs')
  const destination = join(temp, 'rust/crates/utilities/data')
  await mkdir(join(temp, 'rust/scripts'), { recursive: true })
  await mkdir(destination, { recursive: true })
  await symlink(
    fileURLToPath(new URL('../../packages/', import.meta.url)),
    join(temp, 'packages'),
    'dir',
  )
  await copyFile(new URL('scripts/sync-utility-contracts.mjs', rust), script)
  execFileSync(process.execPath, ['--preserve-symlinks', script], { stdio: 'inherit' })
  await sync(
    'utility-contracts.json',
    JSON.parse(await readFile(join(destination, 'contract.json'), 'utf8')),
  )
} finally {
  await rm(temp, { recursive: true, force: true })
}
const payrollGenerator = fileURLToPath(new URL('scripts/sync-payroll-tax-fixture.mjs', rust))
execFileSync(process.execPath, [payrollGenerator, '--check'], { stdio: 'inherit' })
await sync(
  'payroll-tax.json',
  JSON.parse(
    await readFile(new URL('crates/payroll-tax-us/tests/typescript-fixture.json', rust), 'utf8'),
  ),
)
const memorySource = fileURLToPath(
  new URL('../../packages/api/bonds/rate-limit/memory/src/provider.ts', import.meta.url),
)
const limits = fileURLToPath(new URL('../tests/published/limits.mjs', import.meta.url))
await sync(
  'memory-window.json',
  JSON.parse(
    execFileSync(process.execPath, [limits, memorySource], {
      input: JSON.stringify({ redis: false, prefix: 'fixture' }),
    }),
  ),
)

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

/**
 * Tests for loading the optional `@molecule/api-database` peer and for the
 * auto-selecting store without a bonded pool.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'

import { beforeAll, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'

import { createAutoEmailVerificationStore } from '../auto-store.js'
import { importDatabaseIfInstalled, isDatabasePackageMissing } from '../optional-database.js'
import { createProvider } from '../provider.js'

/**
 * Imports `@molecule/api-database` in a real Node process from `/`, where it
 * is not installed, and rebuilds the error it throws.
 *
 * @returns Node's own "not installed" error.
 */
const realNotInstalledError = (): Error => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import('@molecule/api-database').then(() => console.log('{}'), (e) => console.log(JSON.stringify({ code: e.code, message: e.message })))",
    ],
    { cwd: '/', encoding: 'utf8' },
  )
  const { code, message } = JSON.parse(output) as { code?: string; message?: string }
  return Object.assign(new Error(message), { code })
}

describe('isDatabasePackageMissing', () => {
  let notInstalled: Error

  beforeAll(() => {
    notInstalled = realNotInstalledError()
  })

  it("recognises Node's error for the package not being installed", () => {
    expect((notInstalled as { code?: string }).code).toBe('ERR_MODULE_NOT_FOUND')
    expect(isDatabasePackageMissing(notInstalled)).toBe(true)
  })

  it('does not treat a missing dependency OF the package as the package missing', () => {
    // Node's message for a dependency the installed package cannot find.
    const transitive = Object.assign(
      new Error(
        "Cannot find package '@molecule/api-i18n' imported from /app/node_modules/@molecule/api-database/dist/provider.js",
      ),
      { code: 'ERR_MODULE_NOT_FOUND' },
    )
    expect(isDatabasePackageMissing(transitive)).toBe(false)
  })

  it.each([
    [
      'another error code',
      Object.assign(new Error("'@molecule/api-database'"), { code: 'EACCES' }),
    ],
    ['no code', new Error("Cannot find package '@molecule/api-database'")],
    ['a non-Error value', { code: 'ERR_MODULE_NOT_FOUND', message: "'@molecule/api-database'" }],
    ['undefined', undefined],
  ])('returns false for %s', (_label, error) => {
    expect(isDatabasePackageMissing(error)).toBe(false)
  })
})

describe('importDatabaseIfInstalled', () => {
  it('returns the module when it is installed', async () => {
    const database = await importDatabaseIfInstalled()
    expect(typeof database?.hasPool).toBe('function')
  })
})

describe('auto store without a bonded pool', () => {
  it('keeps tokens in process memory', async () => {
    unbond('database')
    const ev = createProvider({ store: createAutoEmailVerificationStore() })

    const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
    await expect(ev.verify(token)).resolves.toMatchObject({ valid: true })
    await expect(ev.verify(token)).resolves.toEqual({ valid: false, reason: 'used' })
  })
})

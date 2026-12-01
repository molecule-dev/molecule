import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import bcrypt from 'bcrypt'
import { expect, it } from 'vitest'

it('installs only bcryptjs with scripts disabled and verifies existing native hashes', async () => {
  const consumer = mkdtempSync(join(tmpdir(), 'bcrypt-consumer-'))
  try {
    // Install packed copies of the real local packages so this test works offline
    // and the provider cannot see its own devDependencies through a workspace link.
    const packages = [
      '@molecule/api-password',
      '@molecule/api-analytics',
      '@molecule/api-i18n',
      '@molecule/api-bond',
    ]
    const dependencies: Record<string, string> = {
      '@molecule/api-password-bcrypt': `file:${resolve(import.meta.dirname, '../..')}`,
    }
    for (const name of packages) {
      const entry = fileURLToPath(import.meta.resolve(name))
      dependencies[name] = `file:${resolve(dirname(entry), '..')}`
    }
    dependencies.bcryptjs = `file:${dirname(fileURLToPath(import.meta.resolve('bcryptjs')))}`
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, dependencies }))
    execFileSync(
      'npm',
      [
        'install',
        '--offline',
        '--cache',
        join(consumer, '.npm-cache'),
        '--install-links',
        '--ignore-scripts',
        '--legacy-peer-deps=false',
        '--include=optional',
        '--no-audit',
        '--no-fund',
      ],
      { cwd: consumer, stdio: 'pipe' },
    )
    const lock = JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'))
    expect(lock.packages['node_modules/@molecule/api-password-bcrypt'].dependencies).toHaveProperty(
      'bcryptjs',
    )
    const installed = Object.keys(lock.packages)
    expect(installed.filter((path) => path.endsWith('node_modules/bcryptjs'))).toHaveLength(1)
    expect(installed.filter((path) => path.endsWith('node_modules/bcrypt'))).toEqual([])

    const storedHash = await bcrypt.hash('existing-password', 10)
    const verify = (expectedFailures: number) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import assert from 'node:assert/strict'
           import { setProvider } from '@molecule/api-analytics'
           import { loadNativeBcrypt, provider } from '@molecule/api-password-bcrypt'
           const failures = []
           setProvider({ track: async event => failures.push(event) })
           assert.equal(await loadNativeBcrypt(), null)
           assert.equal(await provider.compare('existing-password', process.argv[1]), true)
           assert.equal(await provider.compare('wrong', process.argv[1]), false)
           process.stdout.write(await provider.hash('new-password', 10))
           assert.equal(failures.length, Number(process.argv[2]))
           if (failures.length) assert.equal(failures[0].properties.operation, 'loadNativeBcrypt')`,
          storedHash,
          String(expectedFailures),
        ],
        { cwd: consumer, encoding: 'utf8' },
      )
    const defaultInstall = verify(0)
    expect(defaultInstall.status, defaultInstall.stderr).toBe(0)
    expect(defaultInstall.stderr).toBe('')
    await expect(bcrypt.compare('new-password', defaultInstall.stdout)).resolves.toBe(true)

    // A broken native installation can fail during resolution, before its
    // binding is even imported. Existing accounts must still be able to log in.
    const addon = join(consumer, 'node_modules/bcrypt')
    mkdirSync(addon)
    writeFileSync(join(addon, 'package.json'), '{')
    const brokenAddon = verify(1)
    expect(brokenAddon.status, brokenAddon.stderr).toBe(0)
    expect(brokenAddon.stderr).toMatch(/fell back to bcryptjs/)
  } finally {
    rmSync(consumer, { recursive: true, force: true })
  }
}, 30_000)

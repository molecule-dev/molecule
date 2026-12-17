/**
 * Regression checks for `flutter/scripts/parity.py` source digests:
 * JS build/test `devDependencies` bumps (e.g. `vite`) must not invalidate Flutter
 * parity evidence, while runtime dependencies and `src/` edits still must.
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PARITY_SCRIPT = join(ROOT, 'flutter', 'scripts', 'parity.py')

function computeFlutterDigest(pkgDir: string): string {
  const py = [
    'import importlib.util, pathlib, sys',
    'spec = importlib.util.spec_from_file_location("fp", pathlib.Path(sys.argv[1]))',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print(mod.digest(pathlib.Path(sys.argv[2])))',
  ].join('\n')
  return execFileSync('python3', ['-B', '-c', py, PARITY_SCRIPT, pkgDir], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  }).trim()
}

describe('flutter/scripts/parity.py digest()', () => {
  it('ignores devDependencies, package version, and @molecule/* pin bumps while still detecting runtime deps and src/ changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flutter-parity-digest-'))
    try {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src', 'index.ts'), 'export const value = 1\n', 'utf8')
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-demo',
          version: '1.0.0',
          dependencies: { '@molecule/app-i18n': '1.0.0', zod: '3.23.0' },
          peerDependencies: { '@molecule/app-ui': '^1.19.0' },
          devDependencies: { vite: '8.3.5', vitest: '4.1.0' },
        }),
        'utf8',
      )

      const baseline = computeFlutterDigest(dir)

      // Pure devDependencies, version, and @molecule/* pin bumps keep the exact same digest.
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-demo',
          version: '1.1.0',
          dependencies: { '@molecule/app-i18n': '1.2.0', zod: '3.23.0' },
          peerDependencies: { '@molecule/app-ui': '^1.20.0' },
          devDependencies: { vite: '8.3.8', vitest: '4.2.0', typescript: '5.9.0' },
        }),
        'utf8',
      )
      expect(computeFlutterDigest(dir)).toBe(baseline)

      // Non-@molecule runtime dependency bump MUST invalidate the digest.
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-demo',
          version: '1.1.0',
          dependencies: { '@molecule/app-i18n': '1.2.0', zod: '4.0.0' },
          peerDependencies: { '@molecule/app-ui': '^1.20.0' },
          devDependencies: { vite: '8.3.8' },
        }),
        'utf8',
      )
      expect(computeFlutterDigest(dir)).not.toBe(baseline)

      // Restore runtime deps, then change src/ — MUST invalidate the digest.
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-demo',
          version: '1.1.0',
          dependencies: { '@molecule/app-i18n': '1.2.0', zod: '3.23.0' },
          peerDependencies: { '@molecule/app-ui': '^1.20.0' },
          devDependencies: { vite: '8.3.8' },
        }),
        'utf8',
      )
      expect(computeFlutterDigest(dir)).toBe(baseline)

      writeFileSync(join(dir, 'src', 'index.ts'), 'export const value = 2\n', 'utf8')
      expect(computeFlutterDigest(dir)).not.toBe(baseline)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

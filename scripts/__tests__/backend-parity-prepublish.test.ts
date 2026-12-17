/**
 * Regression checks for the pre-publish parity rules across the native backend scorecards
 * (`java`, `csharp`, `elixir`, `php`, `ruby`).
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'

import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..', '..')

describe('native backend pre-publish parity scripts', () => {
  it('refuses combining --check with --skip-tests or --skip-installed (fail-closed)', () => {
    expect(() =>
      execFileSync(process.execPath, ['elixir/scripts/parity.mjs', '--check', '--skip-tests'], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).toThrow()

    expect(() =>
      execFileSync('python3', ['php/scripts/parity.py', '--check', '--skip-tests'], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).toThrow()

    expect(() =>
      execFileSync(process.execPath, ['ruby/scripts/parity.mjs', '--check', '--skip-installed'], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).toThrow()
  })

  it('rejects floating ranges and pins newer than workspace in java/csharp/php semver helpers', () => {
    const script = [
      'import importlib.util, pathlib',
      'for rel in ("java/scripts/parity.py", "csharp/scripts/parity.py", "php/scripts/parity.py"):',
      '    spec = importlib.util.spec_from_file_location("p", pathlib.Path(rel))',
      '    mod = importlib.util.module_from_spec(spec)',
      '    spec.loader.exec_module(mod)',
      '    assert mod.semver_tuple("1.27.0") == (1, 27, 0), rel',
      '    assert mod.semver_tuple("^1.27.0") is None, rel',
      '    assert mod.semver_tuple("~1.27.0") is None, rel',
      '    assert mod.semver_tuple("1.26.0") <= mod.semver_tuple("1.27.0"), rel',
      '    assert mod.semver_tuple("1.28.0") > mod.semver_tuple("1.27.0"), rel',
      'print("OK")',
    ].join('\n')
    const out = execFileSync('python3', ['-c', script], { cwd: ROOT, encoding: 'utf8' })
    expect(out.trim()).toBe('OK')
  })

  // Runs java/scripts/parity.py --check against the committed workspace versions (ignores src/ dirt).
  it('java parity --check succeeds during pre-publish version bumps', { timeout: 30_000 }, () => {
    const javaOut = execFileSync('python3', ['java/scripts/parity.py', '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    expect(javaOut).toContain('Java parity inventory covers')
  })

  it(
    'php sync-locales --check accepts published pins <= workspace version',
    { timeout: 30_000 },
    () => {
      const phpOut = execFileSync(process.execPath, ['scripts/sync-locales.mjs', '--check'], {
        cwd: resolve(ROOT, 'php'),
        encoding: 'utf8',
      })
      expect(phpOut).toContain('Checked ')
    },
  )
})

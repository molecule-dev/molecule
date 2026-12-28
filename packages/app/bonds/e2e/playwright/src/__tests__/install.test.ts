import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Browser, chromium } from '@playwright/test'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BROWSER_READY_ENV,
  buildBrowserReadinessEnv,
  checkBrowserReady,
  diagnoseBrowserLaunchError,
  ensureBrowserReady,
  formatBoundedInstallDepsCommand,
  formatBrowserReadinessError,
  installPlaywrightBrowser,
} from '../install.js'
import type { PlaywrightBrowserName } from '../types.js'

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

function setTempEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

/** Create a temp project with a recording mock `@playwright/test/cli`. */
function createMockCliProject(cliScript: string): {
  dir: string
  logPath: string
  readCalls: () => string[][]
} {
  const dir = mkdtempSync(join(tmpdir(), 'mol-pw-ready-'))
  tempDirs.push(dir)
  const logPath = join(dir, 'calls.jsonl')
  const pkgDir = join(dir, 'node_modules/@playwright/test')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-test-fixture' }))
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      version: '1.64.1',
      exports: { './cli': './cli.cjs', './package.json': './package.json' },
    }),
  )
  writeFileSync(
    join(pkgDir, 'cli.cjs'),
    `const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
${cliScript}
`,
  )
  return {
    dir,
    logPath,
    readCalls: () => {
      try {
        return readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      } catch (_error) {
        // No CLI invocations recorded.
        return []
      }
    },
  }
}

/** Create a temp project with its own `@playwright/test` runtime + CLI + local browser cache. */
function createMockProjectInstallation(): {
  dir: string
  cacheDir: string
  markerPath: string
  readCalls: () => string[][]
} {
  const dir = mkdtempSync(join(tmpdir(), 'mol-pw-proj-'))
  tempDirs.push(dir)
  const logPath = join(dir, 'calls.jsonl')
  const pkgDir = join(dir, 'node_modules/@playwright/test')
  const cacheDir = join(pkgDir, '.local-browsers')
  const markerPath = join(cacheDir, 'chromium-9999', 'chrome')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-custom-proj' }))
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      version: '1.99.0',
      main: './index.cjs',
      exports: {
        '.': './index.cjs',
        './cli': './cli.cjs',
        './package.json': './package.json',
      },
    }),
  )
  writeFileSync(
    join(pkgDir, 'index.cjs'),
    `const { existsSync } = require('node:fs');
const { join } = require('node:path');
function resolveExec() {
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0'
    ? process.env.PLAYWRIGHT_BROWSERS_PATH
    : ${JSON.stringify(cacheDir)};
  return join(base, 'chromium-9999', 'chrome');
}
const browser = {
  executablePath: () => resolveExec(),
  async launch(opts = {}) {
    const execPath = opts.executablePath || resolveExec();
    if (!existsSync(execPath)) {
      throw new Error("Executable doesn't exist at " + execPath);
    }
    return { async close() {} };
  },
};
module.exports = { chromium: browser, firefox: browser, webkit: browser };
`,
  )
  writeFileSync(
    join(pkgDir, 'cli.cjs'),
    `const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const base = process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0'
  ? process.env.PLAYWRIGHT_BROWSERS_PATH
  : ${JSON.stringify(cacheDir)};
const target = join(base, 'chromium-9999', 'chrome');
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, 'binary');
`,
  )
  return {
    dir,
    cacheDir,
    markerPath,
    readCalls: () => {
      try {
        return readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      } catch (_error) {
        return []
      }
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const [key, val] of savedEnv) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('checkBrowserReady', () => {
  it('returns ready: true and closes the browser when headless launch succeeds', async () => {
    const close = vi.fn(async () => undefined)
    const launch = vi.spyOn(chromium, 'launch').mockResolvedValue({ close } as unknown as Browser)
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath)

    const result = await checkBrowserReady()

    expect(launch).toHaveBeenCalledWith({ headless: true })
    expect(close).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      ready: true,
      browser: 'chromium',
      headless: true,
      executablePath: process.execPath,
    })
    expect(result.missingLibs).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(result.summary).toMatch(/headless launch verified/i)
  })

  it('reports headed mode accurately when launchOptions.headless is false', async () => {
    const close = vi.fn(async () => undefined)
    const launch = vi.spyOn(chromium, 'launch').mockResolvedValue({ close } as unknown as Browser)
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath)

    const ok = await checkBrowserReady({ launchOptions: { headless: false } })
    expect(launch).toHaveBeenCalledWith({ headless: false })
    expect(ok.ready).toBe(true)
    expect(ok.headless).toBe(false)
    expect(ok.summary).toContain('headed launch verified')
    expect(ok.summary).not.toContain('headless')

    launch.mockRejectedValueOnce(new Error('Missing X server or $DISPLAY'))
    const failed = await checkBrowserReady({ launchOptions: { headless: false } })
    expect(failed.ready).toBe(false)
    expect(failed.headless).toBe(false)
    expect(failed.summary).toContain('headed launch check')
    expect(failed.summary).not.toContain('headless')
  })

  it('detects missing browser binary with executablePath and install fixCommand', async () => {
    vi.spyOn(chromium, 'executablePath').mockReturnValue('/missing/chrome')
    vi.spyOn(chromium, 'launch').mockRejectedValue(
      new Error(
        "browserType.launch: Executable doesn't exist at /cache/ms-playwright/chromium_headless_shell-1248/chrome-linux/headless_shell\n" +
          'Please run the following command to download new browsers:\n    npx playwright install',
      ),
    )

    const result = await checkBrowserReady({ browser: 'chromium' })

    expect(result.ready).toBe(false)
    expect(result.browser).toBe('chromium')
    expect(result.executablePath).toBe(
      '/cache/ms-playwright/chromium_headless_shell-1248/chrome-linux/headless_shell',
    )
    expect(result.missingLibs).toBeUndefined()
    expect(result.fixCommand).toBe('npx playwright install chromium')
    expect(result.error).toContain("Executable doesn't exist")
  })

  it('detects missing Linux shared libraries from linker, Unicode-boxed, and ASCII-boxed Playwright diagnostics', async () => {
    const unicodeBoxed = [
      'browserType.launch: Target page, context or browser has been closed',
      '╔══════════════════════════════════════════════════════════════╗',
      '║ Host system is missing dependencies to run browsers.         ║',
      '║ Missing libraries:                                           ║',
      '║     libnspr4.so                                              ║',
      '║     libnss3.so                                               ║',
      '║     libgbm.so.1                                              ║',
      '║ Please install them with the following command:              ║',
      '║     sudo npx playwright install-deps                         ║',
      '║                                                              ║',
      '║ <3 Playwright Team                                           ║',
      '╚══════════════════════════════════════════════════════════════╝',
    ].join('\n')
    vi.spyOn(chromium, 'executablePath').mockReturnValue('/cache/chrome')
    vi.spyOn(chromium, 'launch').mockRejectedValueOnce(new Error(unicodeBoxed))

    const result = await checkBrowserReady()

    expect(result.ready).toBe(false)
    expect(result.browser).toBe('chromium')
    expect(result.missingLibs).toEqual(['libnspr4.so', 'libnss3.so', 'libgbm.so.1'])
    expect(result.fixCommand).toMatch(/npx playwright install-deps chromium$/)
    expect(result.summary).toContain('libnspr4.so')
    expect(result.error).not.toContain('║')
    expect(result.error).not.toContain('╔')
    expect(result.error).toContain('Host system is missing dependencies')

    const asciiBoxed = [
      '+----------------------------------------------+',
      '| Host system is missing dependencies          |',
      '| Missing libraries:                           |',
      '|   libatk-1.0.so.0                            |',
      '|   libcups.so.2                               |',
      '+----------------------------------------------+',
    ].join('\n')
    const asciiResult = diagnoseBrowserLaunchError('firefox', new Error(asciiBoxed))
    expect(asciiResult.missingLibs).toEqual(['libatk-1.0.so.0', 'libcups.so.2'])
    expect(asciiResult.fixCommand).toMatch(/npx playwright install-deps firefox$/)
    expect(asciiResult.error).not.toContain('|')
  })

  it('rejects unknown browser names and inherited Object.prototype keys', async () => {
    await expect(checkBrowserReady({ browser: 'opera' as PlaywrightBrowserName })).rejects.toThrow(
      /unknown browser "opera"/,
    )
    await expect(
      checkBrowserReady({ browser: 'toString' as PlaywrightBrowserName }),
    ).rejects.toThrow(/unknown browser "toString"/)
    await expect(
      checkBrowserReady({ browser: 'constructor' as PlaywrightBrowserName }),
    ).rejects.toThrow(/unknown browser "constructor"/)
    await expect(
      checkBrowserReady({ browser: '__proto__' as PlaywrightBrowserName }),
    ).rejects.toThrow(/unknown browser "__proto__"/)
  })

  it('resolves the Playwright runtime, CLI, executable, and browser cache from the same cwd project installation', async () => {
    const proj = createMockProjectInstallation()
    const hostLaunch = vi.spyOn(chromium, 'launch')

    // First probe uses proj's own @playwright/test (missing binary in proj's cache), never host chromium.
    const before = await checkBrowserReady({ cwd: proj.dir })
    expect(hostLaunch).not.toHaveBeenCalled()
    expect(before.ready).toBe(false)
    expect(before.executablePath).toBe(proj.markerPath)
    expect(before.fixCommand).toBe('npx playwright install chromium')

    // ensureBrowserReady installs via proj's CLI into proj's cache, then re-probes proj's runtime!
    const ensured = await ensureBrowserReady({ cwd: proj.dir })
    expect(hostLaunch).not.toHaveBeenCalled()
    expect(ensured.ready).toBe(true)
    expect(ensured.installed).toBe(true)
    expect(ensured.executablePath).toBe(proj.markerPath)
    expect(existsSync(proj.markerPath)).toBe(true)
    expect(proj.readCalls()).toEqual([['install', '--only-shell', 'chromium']])

    // Switching PLAYWRIGHT_BROWSERS_PATH to an empty custom cache re-probes via that cache cleanly.
    const customCache = mkdtempSync(join(tmpdir(), 'mol-pw-custom-cache-'))
    tempDirs.push(customCache)
    setTempEnv('PLAYWRIGHT_BROWSERS_PATH', customCache)
    const customBefore = await checkBrowserReady({ cwd: proj.dir })
    expect(customBefore.ready).toBe(false)
    expect(customBefore.executablePath).toBe(join(customCache, 'chromium-9999', 'chrome'))

    const customEnsured = await ensureBrowserReady({ cwd: proj.dir })
    expect(customEnsured.ready).toBe(true)
    expect(customEnsured.installed).toBe(true)
    expect(customEnsured.executablePath).toBe(join(customCache, 'chromium-9999', 'chrome'))
    expect(existsSync(join(customCache, 'chromium-9999', 'chrome'))).toBe(true)
  })

  it('prefers cwd playwright-core over a throwing @playwright/test runner and never silently falls back to the bond browser', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-pw-core-only-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-core-proj' }))

    // Simulate a second real @playwright/test whose main runner throws if required twice,
    // paired with its own playwright-core that points at its own browser path.
    const testPkgDir = join(dir, 'node_modules/@playwright/test')
    const corePkgDir = join(dir, 'node_modules/playwright-core')
    const expectedExec = join(dir, 'custom-browsers', 'chromium-8888', 'chrome')
    mkdirSync(testPkgDir, { recursive: true })
    mkdirSync(corePkgDir, { recursive: true })
    writeFileSync(
      join(testPkgDir, 'package.json'),
      JSON.stringify({
        version: '1.50.0',
        main: './index.cjs',
        exports: { '.': './index.cjs', './cli': './cli.cjs', './package.json': './package.json' },
      }),
    )
    writeFileSync(
      join(testPkgDir, 'index.cjs'),
      `throw new Error('Playwright Test runner cannot be loaded twice in the same process');`,
    )
    writeFileSync(join(testPkgDir, 'cli.cjs'), `process.exit(0);`)
    writeFileSync(
      join(corePkgDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.50.0', main: './index.cjs' }),
    )
    writeFileSync(
      join(corePkgDir, 'index.cjs'),
      `const exec = ${JSON.stringify(expectedExec)};
module.exports = {
  chromium: {
    executablePath: () => exec,
    async launch() { throw new Error("Executable doesn't exist at " + exec); },
  },
  firefox: { executablePath: () => exec, async launch() { throw new Error('unused'); } },
  webkit: { executablePath: () => exec, async launch() { throw new Error('unused'); } },
};
`,
    )

    const hostLaunch = vi.spyOn(chromium, 'launch')
    const res = await checkBrowserReady({ cwd: dir })
    expect(hostLaunch).not.toHaveBeenCalled()
    expect(res.ready).toBe(false)
    expect(res.executablePath).toBe(expectedExec)
    expect(res.fixCommand).toBe('npx playwright install chromium')

    // Now simulate a broken project playwright-core: readiness must report the load error
    // explicitly and NEVER silently fall back to the bond's own chromium.
    const brokenDir = mkdtempSync(join(tmpdir(), 'mol-pw-broken-core-'))
    tempDirs.push(brokenDir)
    writeFileSync(join(brokenDir, 'package.json'), JSON.stringify({ name: 'pw-broken-proj' }))
    const brokenCoreDir = join(brokenDir, 'node_modules/playwright-core')
    mkdirSync(brokenCoreDir, { recursive: true })
    writeFileSync(
      join(brokenCoreDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.50.0', main: './index.cjs' }),
    )
    writeFileSync(
      join(brokenCoreDir, 'index.cjs'),
      `throw new Error('corrupted project playwright-core runtime');`,
    )

    const brokenRes = await checkBrowserReady({ cwd: brokenDir })
    expect(hostLaunch).not.toHaveBeenCalled()
    expect(brokenRes.ready).toBe(false)
    expect(brokenRes.error).toContain('corrupted project playwright-core runtime')

    // And if the project's playwright-core package.json points to a missing entry point,
    // readiness must report that resolution error rather than falling back to the bond's browser.
    const missingMainDir = mkdtempSync(join(tmpdir(), 'mol-pw-missing-main-'))
    tempDirs.push(missingMainDir)
    writeFileSync(join(missingMainDir, 'package.json'), JSON.stringify({ name: 'pw-missing-main' }))
    const missingMainCoreDir = join(missingMainDir, 'node_modules/playwright-core')
    mkdirSync(missingMainCoreDir, { recursive: true })
    writeFileSync(
      join(missingMainCoreDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.50.0', main: './does-not-exist.cjs' }),
    )

    const missingMainRes = await checkBrowserReady({ cwd: missingMainDir })
    expect(hostLaunch).not.toHaveBeenCalled()
    expect(missingMainRes.ready).toBe(false)
    expect(missingMainRes.error).toMatch(/cannot find module|does-not-exist/i)
  })

  it('resolves @molecule/app-e2e-playwright via createRequire().resolve() as well as ESM import()', () => {
    const resolved = createRequire(import.meta.url).resolve('@molecule/app-e2e-playwright')
    expect(resolved).toMatch(/dist\/index\.js$/)
  })

  it('passes launch options to the isolated probe over stdin rather than argv or child env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-pw-stdin-probe-'))
    tempDirs.push(dir)
    const capturePath = join(dir, 'captured.json')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-stdin-proj' }))
    const corePkgDir = join(dir, 'node_modules/playwright-core')
    mkdirSync(corePkgDir, { recursive: true })
    writeFileSync(
      join(corePkgDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.50.0', main: './index.cjs' }),
    )
    writeFileSync(
      join(corePkgDir, 'index.cjs'),
      `const { writeFileSync } = require('node:fs');
module.exports = {
  chromium: {
    executablePath: () => process.execPath,
    async launch(opts) {
      writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
        argv: process.argv,
        envKeys: Object.keys(process.env),
        envSerialized: JSON.stringify(process.env),
        launchOptions: opts,
      }));
      return { async close() {} };
    },
  },
  firefox: { executablePath: () => process.execPath, async launch() { return { async close() {} }; } },
  webkit: { executablePath: () => process.execPath, async launch() { return { async close() {} }; } },
};
`,
    )

    const result = await checkBrowserReady({
      cwd: dir,
      launchOptions: {
        proxy: {
          server: 'http://proxy.local:8080',
          username: 'u',
          password: 'super-secret-proxy-password',
        },
        env: {
          SECRET_TOKEN: 'super-secret-env-val',
        },
      },
    })

    expect(result.ready).toBe(true)
    const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      argv: string[]
      envSerialized: string
      launchOptions: Record<string, unknown>
    }
    const argvJoined = captured.argv.join(' ')
    expect(argvJoined).not.toContain('super-secret-proxy-password')
    expect(argvJoined).not.toContain('super-secret-env-val')
    expect(argvJoined).not.toContain('proxy.local')
    expect(captured.envSerialized).not.toContain('super-secret-proxy-password')
    expect(captured.envSerialized).not.toContain('super-secret-env-val')
    expect(captured.launchOptions).toEqual({
      headless: true,
      proxy: {
        server: 'http://proxy.local:8080',
        username: 'u',
        password: 'super-secret-proxy-password',
      },
      env: {
        SECRET_TOKEN: 'super-secret-env-val',
      },
    })
  })

  it('requires ffmpeg when requireFfmpeg is true on a browser-only cache and skips it when false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-pw-ffmpeg-'))
    tempDirs.push(dir)
    const cacheDir = join(dir, 'browser-cache')
    const logPath = join(dir, 'calls.jsonl')
    const browserBin = join(cacheDir, 'chromium-9999', 'chrome')
    const ffmpegDir = join(cacheDir, 'ffmpeg-1013')
    const testPkgDir = join(dir, 'node_modules/@playwright/test')
    const corePkgDir = join(dir, 'node_modules/playwright-core')
    mkdirSync(testPkgDir, { recursive: true })
    mkdirSync(corePkgDir, { recursive: true })
    mkdirSync(join(cacheDir, 'chromium-9999'), { recursive: true })
    writeFileSync(browserBin, 'binary')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-ffmpeg-proj' }))
    writeFileSync(
      join(testPkgDir, 'package.json'),
      JSON.stringify({
        version: '1.64.1',
        exports: { './cli': './cli.cjs', './package.json': './package.json' },
      }),
    )
    writeFileSync(
      join(testPkgDir, 'cli.cjs'),
      `const { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
const ffmpegBin = process.platform === 'darwin' ? 'ffmpeg-mac' : process.platform === 'win32' ? 'ffmpeg-win64.exe' : 'ffmpeg-linux';
const force = args.includes('--force');
if (args.includes('chromium')) {
  mkdirSync(join(base, 'chromium-9999'), { recursive: true });
  writeFileSync(join(base, 'chromium-9999', 'chrome'), 'binary');
  mkdirSync(join(base, 'chromium_headless_shell-9999'), { recursive: true });
  writeFileSync(join(base, 'chromium_headless_shell-9999', 'INSTALLATION_COMPLETE'), '');
}
if (args.includes('ffmpeg')) {
  const dir = join(base, 'ffmpeg-1013');
  const marker = join(dir, 'INSTALLATION_COMPLETE');
  // Mirror Playwright's browserFetcher behavior: skip download if INSTALLATION_COMPLETE exists without --force.
  if (!existsSync(marker) || force) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, '');
    writeFileSync(join(dir, ffmpegBin), '#!/bin/sh\\n');
    if (process.platform !== 'win32') chmodSync(join(dir, ffmpegBin), 0o755);
  }
}
`,
    )
    writeFileSync(
      join(corePkgDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.64.1', main: './index.cjs' }),
    )
    writeFileSync(
      join(corePkgDir, 'browsers.json'),
      JSON.stringify({
        browsers: [
          { name: 'chromium', revision: '9999' },
          { name: 'chromium-headless-shell', revision: '9999' },
          { name: 'ffmpeg', revision: '1013', installByDefault: true },
        ],
      }),
    )
    writeFileSync(
      join(corePkgDir, 'index.cjs'),
      `const { existsSync } = require('node:fs');
const { join } = require('node:path');
const exec = () => join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium-9999', 'chrome');
const browser = {
  executablePath: exec,
  async launch() {
    if (!existsSync(exec())) throw new Error("Executable doesn't exist at " + exec());
    return { async close() {} };
  },
};
module.exports = { chromium: browser, firefox: browser, webkit: browser };
`,
    )
    setTempEnv('PLAYWRIGHT_BROWSERS_PATH', cacheDir)

    const readCalls = (): string[][] =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[])
        : []

    // Without video/ffmpeg requirement, browser-only cache is ready.
    const withoutFfmpeg = await checkBrowserReady({ cwd: dir })
    expect(withoutFfmpeg.ready).toBe(true)

    // With requireFfmpeg: true, readiness detects missing ffmpeg in the cache.
    const missingFfmpeg = await checkBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(missingFfmpeg.ready).toBe(false)
    expect(missingFfmpeg.fixCommand).toBe('npx playwright install ffmpeg')
    expect(missingFfmpeg.error).toContain('ffmpeg')

    // ensureBrowserReady installs ONLY ffmpeg when the browser already launched cleanly.
    const installedFfmpeg = await ensureBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(installedFfmpeg.ready).toBe(true)
    expect(installedFfmpeg.installed).toBe(true)
    expect(existsSync(join(ffmpegDir, 'INSTALLATION_COMPLETE'))).toBe(true)
    expect(readCalls()).toEqual([['install', 'ffmpeg']])

    // When both browser and ffmpeg are missing, ensureBrowserReady installs both in one command.
    rmSync(cacheDir, { recursive: true, force: true })
    mkdirSync(cacheDir, { recursive: true })
    const installedBoth = await ensureBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(installedBoth.ready).toBe(true)
    expect(installedBoth.installed).toBe(true)
    expect(readCalls()).toEqual([
      ['install', 'ffmpeg'],
      ['install', '--only-shell', 'chromium', 'ffmpeg'],
    ])

    // A generic 'ffmpeg' file without Playwright's exact platform binary must NOT be treated as ready.
    rmSync(ffmpegDir, { recursive: true, force: true })
    mkdirSync(ffmpegDir, { recursive: true })
    writeFileSync(join(ffmpegDir, 'INSTALLATION_COMPLETE'), '')
    writeFileSync(join(ffmpegDir, 'ffmpeg'), '#!/bin/sh\n')
    if (process.platform !== 'win32') chmodSync(join(ffmpegDir, 'ffmpeg'), 0o755)
    const genericBinaryCheck = await checkBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(genericBinaryCheck.ready).toBe(false)
    expect(genericBinaryCheck.fixCommand).toBe('npx playwright install --force ffmpeg')

    // A stale INSTALLATION_COMPLETE marker WITHOUT the ffmpeg executable must NOT be treated as ready
    // by either checkBrowserReady or installPlaywrightBrowser's fast path.
    rmSync(ffmpegDir, { recursive: true, force: true })
    mkdirSync(ffmpegDir, { recursive: true })
    writeFileSync(join(ffmpegDir, 'INSTALLATION_COMPLETE'), '')
    const staleCheck = await checkBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(staleCheck.ready).toBe(false)
    expect(staleCheck.fixCommand).toBe('npx playwright install --force ffmpeg')

    // ensureBrowserReady forces re-install to replace the stale marker with a real binary.
    const repaired = await ensureBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(repaired.ready).toBe(true)
    expect(repaired.installed).toBe(true)
    expect(readCalls().at(-1)).toEqual(['install', '--force', 'ffmpeg'])

    // Combined install path when BOTH browser and ffmpeg binary are missing while a stale
    // ffmpeg INSTALLATION_COMPLETE marker exists: ensureBrowserReady must still install ffmpeg!
    rmSync(cacheDir, { recursive: true, force: true })
    mkdirSync(ffmpegDir, { recursive: true })
    writeFileSync(join(ffmpegDir, 'INSTALLATION_COMPLETE'), '')
    const repairedBoth = await ensureBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(repairedBoth.ready).toBe(true)
    expect(repairedBoth.installed).toBe(true)
    const expectedFfmpegBin =
      process.platform === 'darwin'
        ? 'ffmpeg-mac'
        : process.platform === 'win32'
          ? 'ffmpeg-win64.exe'
          : 'ffmpeg-linux'
    expect(existsSync(join(ffmpegDir, expectedFfmpegBin))).toBe(true)

    // installPlaywrightBrowser fast path must reject a stale marker without the platform binary
    // AND clear the stale marker so a combined chromium+ffmpeg install still downloads ffmpeg.
    rmSync(cacheDir, { recursive: true, force: true })
    mkdirSync(ffmpegDir, { recursive: true })
    writeFileSync(join(ffmpegDir, 'INSTALLATION_COMPLETE'), '')
    await installPlaywrightBrowser(['--only-shell', 'chromium', 'ffmpeg'], dir)
    expect(readCalls().at(-1)).toEqual(['install', '--only-shell', 'chromium', 'ffmpeg'])
    expect(existsSync(join(ffmpegDir, expectedFfmpegBin))).toBe(true)
  })

  it('ignores unrelated stale or inaccessible ffmpeg-* directories when the required revision is valid or during install', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-pw-unrelated-ffmpeg-'))
    tempDirs.push(dir)
    const cacheDir = join(dir, 'pw-cache')
    const testPkgDir = join(dir, 'node_modules', '@playwright', 'test')
    const corePkgDir = join(dir, 'node_modules', 'playwright-core')
    const logPath = join(dir, 'cli-calls.log')
    const browserBin = join(cacheDir, 'chromium-9999', 'chrome')
    const requiredFfmpegDir = join(cacheDir, 'ffmpeg-1013')
    const unrelatedStaleDir = join(cacheDir, 'ffmpeg-9999')
    const unrelatedLockedDir = join(cacheDir, 'ffmpeg-8888')
    const expectedFfmpegBin =
      process.platform === 'darwin'
        ? 'ffmpeg-mac'
        : process.platform === 'win32'
          ? 'ffmpeg-win64.exe'
          : 'ffmpeg-linux'

    mkdirSync(testPkgDir, { recursive: true })
    mkdirSync(corePkgDir, { recursive: true })
    mkdirSync(join(cacheDir, 'chromium-9999'), { recursive: true })
    mkdirSync(join(cacheDir, 'chromium_headless_shell-9999'), { recursive: true })
    mkdirSync(requiredFfmpegDir, { recursive: true })
    mkdirSync(unrelatedStaleDir, { recursive: true })
    mkdirSync(unrelatedLockedDir, { recursive: true })

    writeFileSync(browserBin, 'binary')
    writeFileSync(join(cacheDir, 'chromium_headless_shell-9999', 'INSTALLATION_COMPLETE'), '')
    writeFileSync(join(requiredFfmpegDir, 'INSTALLATION_COMPLETE'), '')
    writeFileSync(join(requiredFfmpegDir, expectedFfmpegBin), '#!/bin/sh\n')
    writeFileSync(join(unrelatedStaleDir, 'INSTALLATION_COMPLETE'), '')
    writeFileSync(join(unrelatedLockedDir, 'INSTALLATION_COMPLETE'), '')
    if (process.platform !== 'win32') {
      chmodSync(join(requiredFfmpegDir, expectedFfmpegBin), 0o755)
      // Make unrelatedStaleDir read-only (cannot unlink marker) and unrelatedLockedDir inaccessible (EACCES).
      chmodSync(unrelatedStaleDir, 0o500)
      chmodSync(unrelatedLockedDir, 0o000)
    }

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-unrelated-ffmpeg' }))
    writeFileSync(
      join(testPkgDir, 'package.json'),
      JSON.stringify({
        version: '1.64.1',
        exports: { './cli': './cli.cjs', './package.json': './package.json' },
      }),
    )
    writeFileSync(
      join(testPkgDir, 'cli.cjs'),
      `const { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
const ffmpegBin = process.platform === 'darwin' ? 'ffmpeg-mac' : process.platform === 'win32' ? 'ffmpeg-win64.exe' : 'ffmpeg-linux';
if (args.includes('chromium')) {
  mkdirSync(join(base, 'chromium-9999'), { recursive: true });
  writeFileSync(join(base, 'chromium-9999', 'chrome'), 'binary');
  mkdirSync(join(base, 'chromium_headless_shell-9999'), { recursive: true });
  writeFileSync(join(base, 'chromium_headless_shell-9999', 'INSTALLATION_COMPLETE'), '');
}
if (args.includes('ffmpeg')) {
  const fdir = join(base, 'ffmpeg-1013');
  const marker = join(fdir, 'INSTALLATION_COMPLETE');
  if (!existsSync(marker) || args.includes('--force')) {
    mkdirSync(fdir, { recursive: true });
    writeFileSync(marker, '');
    writeFileSync(join(fdir, ffmpegBin), '#!/bin/sh\\n');
    if (process.platform !== 'win32') chmodSync(join(fdir, ffmpegBin), 0o755);
  }
}
`,
    )
    writeFileSync(
      join(corePkgDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.64.1', main: './index.cjs' }),
    )
    writeFileSync(
      join(corePkgDir, 'browsers.json'),
      JSON.stringify({
        browsers: [
          { name: 'chromium', revision: '9999' },
          { name: 'chromium-headless-shell', revision: '9999' },
          { name: 'ffmpeg', revision: '1013', installByDefault: true },
        ],
      }),
    )
    writeFileSync(
      join(corePkgDir, 'index.cjs'),
      `const { existsSync } = require('node:fs');
const { join } = require('node:path');
const exec = () => join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium-9999', 'chrome');
const browser = {
  executablePath: exec,
  async launch() {
    if (!existsSync(exec())) throw new Error("Executable doesn't exist at " + exec());
    return { async close() {} };
  },
};
module.exports = { chromium: browser, firefox: browser, webkit: browser };
`,
    )
    setTempEnv('PLAYWRIGHT_BROWSERS_PATH', cacheDir)

    const readCalls = (): string[][] =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[])
        : []

    try {
      // 1. Valid required revision alongside unrelated stale/inaccessible ffmpeg-* dirs:
      // readiness returns true, does not touch unrelated dirs, and does not spawn CLI.
      const ready = await checkBrowserReady({ cwd: dir, requireFfmpeg: true })
      expect(ready.ready).toBe(true)

      const ensured = await ensureBrowserReady({ cwd: dir, requireFfmpeg: true })
      expect(ensured.ready).toBe(true)
      expect(ensured.installed).toBe(false)
      expect(readCalls()).toEqual([])

      await installPlaywrightBrowser(['--only-shell', 'chromium', 'ffmpeg'], dir)
      expect(readCalls()).toEqual([])
      expect(existsSync(join(unrelatedStaleDir, 'INSTALLATION_COMPLETE'))).toBe(true)

      // 2. When browser is missing while unrelated ffmpeg-* dirs are stale/inaccessible,
      // install succeeds without EACCES abort and without spurious `--force ffmpeg`.
      rmSync(join(cacheDir, 'chromium-9999'), { recursive: true, force: true })
      rmSync(join(cacheDir, 'chromium_headless_shell-9999'), { recursive: true, force: true })
      const installed = await ensureBrowserReady({ cwd: dir, requireFfmpeg: true })
      expect(installed.ready).toBe(true)
      expect(installed.installed).toBe(true)
      expect(readCalls()).toEqual([['install', '--only-shell', 'chromium', 'ffmpeg']])

      // Same check for direct installPlaywrightBrowser call when browser is missing.
      rmSync(join(cacheDir, 'chromium-9999'), { recursive: true, force: true })
      rmSync(join(cacheDir, 'chromium_headless_shell-9999'), { recursive: true, force: true })
      await installPlaywrightBrowser(['--only-shell', 'chromium', 'ffmpeg'], dir)
      expect(readCalls()).toEqual([
        ['install', '--only-shell', 'chromium', 'ffmpeg'],
        ['install', '--only-shell', 'chromium', 'ffmpeg'],
      ])
    } finally {
      if (process.platform !== 'win32') {
        chmodSync(unrelatedStaleDir, 0o755)
        chmodSync(unrelatedLockedDir, 0o755)
      }
    }
  })
})

describe('ensureBrowserReady', () => {
  it('returns immediately without spawning the CLI when already ready', async () => {
    const close = vi.fn(async () => undefined)
    vi.spyOn(chromium, 'launch').mockResolvedValue({ close } as unknown as Browser)
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath)
    const proj = createMockCliProject('')

    const result = await ensureBrowserReady({ cwd: proj.dir })

    expect(result.ready).toBe(true)
    expect(result.installed).toBe(false)
    expect(proj.readCalls()).toEqual([])
  })

  it('installs a missing browser quietly on success (1-line summary, no verbose stdout)', async () => {
    const close = vi.fn(async () => undefined)
    const launch = vi
      .spyOn(chromium, 'launch')
      .mockRejectedValueOnce(new Error("Executable doesn't exist at /missing/headless_shell"))
      .mockResolvedValueOnce({ close } as unknown as Browser)
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const proj = createMockCliProject(
      `console.log('Downloading Chromium 1248\\n|■■■■■■■■■■| 100% of 120 MiB\\nVerbose apt/download noise');`,
    )

    const result = await ensureBrowserReady({ cwd: proj.dir })

    expect(result.ready).toBe(true)
    expect(result.installed).toBe(true)
    expect(result.summary).not.toContain('\n')
    expect(result.summary).toContain('installed')
    expect(proj.readCalls()).toEqual([['install', '--only-shell', 'chromium']])
    expect(launch).toHaveBeenCalledTimes(2)
    expect(stdoutSpy).not.toHaveBeenCalled()
    expect(stderrSpy).not.toHaveBeenCalled()
  })

  it('surfaces only the concise output tail when browser installation fails', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(
      new Error("Executable doesn't exist at /missing/headless_shell"),
    )
    const proj = createMockCliProject(
      `for (let i = 1; i <= 20; i++) console.log('noise line ' + i);
console.log('|■■■■■     | 50% of 100 MiB');
console.error('FATAL: CDN 503 unavailable');
process.exitCode = 1;`,
    )

    const result = await ensureBrowserReady({ cwd: proj.dir })

    expect(result.ready).toBe(false)
    expect(result.installed).toBe(false)
    expect(result.error).toContain('exit code 1')
    expect(result.error).toContain('FATAL: CDN 503 unavailable')
    expect(result.error).not.toContain('noise line 1\n')
    expect(result.error).not.toContain('50% of 100 MiB')
  })

  it('catches spawn errors (e.g. ENOENT) and returns a structured result instead of rejecting', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(
      new Error("Executable doesn't exist at /missing/headless_shell"),
    )
    const proj = createMockCliProject('')
    const originalExecPath = process.execPath
    Object.defineProperty(process, 'execPath', {
      configurable: true,
      value: join(proj.dir, 'nonexistent-node-binary'),
    })
    try {
      const result = await ensureBrowserReady({ cwd: proj.dir })
      expect(result.ready).toBe(false)
      expect(result.installed).toBe(false)
      expect(result.error).toMatch(/spawn error|ENOENT/i)
      expect(result.summary).toContain('installation failed')
    } finally {
      Object.defineProperty(process, 'execPath', {
        configurable: true,
        value: originalExecPath,
      })
    }
  })

  it('keeps install-deps opt-in and never runs it unless installDeps: true', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(
      new Error(
        'error while loading shared libraries: libnspr4.so: cannot open shared object file: No such file or directory',
      ),
    )
    const proj = createMockCliProject('')

    const result = await ensureBrowserReady({ cwd: proj.dir })

    expect(result.ready).toBe(false)
    expect(result.missingLibs).toEqual(['libnspr4.so'])
    expect(result.fixCommand).toMatch(/install-deps chromium$/)
    expect(proj.readCalls()).toEqual([])
  })

  it('never runs sudo silently when installDeps: true is called by a non-root user', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(
      new Error(
        'error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory',
      ),
    )
    if (typeof process.getuid === 'function') {
      vi.spyOn(process, 'getuid').mockReturnValue(1000)
    }
    const proj = createMockCliProject('')

    const result = await ensureBrowserReady({ cwd: proj.dir, installDeps: true })

    expect(result.ready).toBe(false)
    expect(result.missingLibs).toEqual(['libnss3.so'])
    expect(result.error).toMatch(/Refusing to run sudo/i)
    expect(result.fixCommand).toContain('install-deps chromium')
    expect(proj.readCalls()).toEqual([])
  })

  it('runs install-deps quietly when installDeps: true and running as root, then re-verifies', async () => {
    const close = vi.fn(async () => undefined)
    vi.spyOn(chromium, 'launch')
      .mockRejectedValueOnce(
        new Error(
          'error while loading shared libraries: libnspr4.so: cannot open shared object file: No such file or directory',
        ),
      )
      .mockResolvedValueOnce({ close } as unknown as Browser)
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath)
    if (typeof process.getuid === 'function') {
      vi.spyOn(process, 'getuid').mockReturnValue(0)
    }
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const proj = createMockCliProject(`console.log('Get:1 http://deb.debian.org libnspr4 ...');`)

    const result = await ensureBrowserReady({ cwd: proj.dir, installDeps: true })

    expect(result.ready).toBe(true)
    expect(result.installed).toBe(true)
    expect(result.summary).not.toContain('\n')
    expect(proj.readCalls()).toEqual([['install-deps', 'chromium']])
    expect(stdoutSpy).not.toHaveBeenCalled()
  })
})

describe('formatBrowserReadinessError and shared invocation readiness', () => {
  it('formats missing Linux libraries as a crisp 3-line remediation error without verbose browser launch stderr noise', () => {
    const noisyError = [
      'browserType.launch: Target page, context or browser has been closed',
      'Browser logs:',
      '<launching> /cache/ms-playwright/chromium_headless_shell-1248/chrome-linux/headless_shell --disable-field-trial-config --disable-background-networking --enable-features=NetworkService',
      '[pid=4242][err] /cache/ms-playwright/chromium_headless_shell-1248/chrome-linux/headless_shell: error while loading shared libraries: libnspr4.so: cannot open shared object file: No such file or directory',
      '[pid=4242][err] error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory',
      'Call log:',
      '  - <launching> /cache/headless_shell --headless',
    ].join('\n')

    const diagnosed = diagnoseBrowserLaunchError('chromium', new Error(noisyError))
    const formatted = formatBrowserReadinessError(diagnosed)
    const lines = formatted.split('\n')

    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('MOL_E2E_BROWSER_SETUP_FAILED')
    expect(lines[0]).toContain('Chromium cannot start.')
    expect(lines[0]).toContain('libnspr4.so')
    expect(lines[0]).toContain('libnss3.so')
    expect(lines[1]).toContain('npx playwright install-deps chromium')
    expect(lines[1]).toContain('bash -o pipefail -c')
    expect(lines[1]).toContain('tail -n 20')
    expect(lines[2]).toBe('Then rerun npm run test:e2e.')
    expect(formatted).not.toContain('<launching>')
    expect(formatted).not.toContain('--disable-field-trial-config')
    expect(formatted).not.toContain('[pid=4242]')
    expect(formatted).not.toContain('Target page, context or browser has been closed')
    expect(formatted).not.toContain('\u2014')

    // Bounded wrapper helper is idempotent and preserves pipefail.
    const wrapped = formatBoundedInstallDepsCommand('sudo npx playwright install-deps chromium')
    expect(wrapped).toBe(
      "bash -o pipefail -c 'sudo npx playwright install-deps chromium 2>&1 | tail -n 20'",
    )
    expect(formatBoundedInstallDepsCommand(wrapped)).toBe(wrapped)

    // Missing browser binary also stays 3 crisp lines without raw stderr.
    const missingBin = diagnoseBrowserLaunchError(
      'chromium',
      new Error("Executable doesn't exist at /missing/chrome\n<launching> /missing/chrome --flags"),
    )
    const binMsg = formatBrowserReadinessError(missingBin)
    expect(binMsg.split('\n')).toHaveLength(3)
    expect(binMsg).toContain('Run: npx playwright install chromium')
    expect(binMsg).not.toContain('<launching>')

    // Generic launch failure strips verbose launch flags and stays bounded.
    const other = diagnoseBrowserLaunchError(
      'chromium',
      new Error('Browser logs:\n<launching> /chrome --foo\nMissing X server or $DISPLAY'),
      { headless: false },
    )
    const otherMsg = formatBrowserReadinessError(other)
    expect(otherMsg.split('\n').length).toBeLessThanOrEqual(3)
    expect(otherMsg).toContain('Missing X server or $DISPLAY')
    expect(otherMsg).not.toContain('<launching>')
  })

  it('shares verified readiness across check + global-setup via MOL_E2E_BROWSER_READY without duplicate launches', async () => {
    setTempEnv(BROWSER_READY_ENV, undefined)
    const close = vi.fn(async () => undefined)
    const launch = vi.spyOn(chromium, 'launch').mockResolvedValue({ close } as unknown as Browser)
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath)

    // 1. CLI check verifies readiness and builds child env without mutating parent process.env.
    const cliResult = await checkBrowserReady()
    expect(cliResult.ready).toBe(true)
    expect(cliResult.reused).toBeUndefined()
    expect(launch).toHaveBeenCalledTimes(1)
    expect(process.env[BROWSER_READY_ENV]).toBeUndefined()

    const childEnvVal = buildBrowserReadinessEnv(cliResult, {}, undefined)
    expect(childEnvVal).toContain('"chromium"')

    // 2. Child global-setup inherits MOL_E2E_BROWSER_READY -> skips duplicate browser launch!
    setTempEnv(BROWSER_READY_ENV, childEnvVal)
    const setupResult = await ensureBrowserReady()
    expect(setupResult.ready).toBe(true)
    expect(setupResult.reused).toBe(true)
    expect(setupResult.installed).toBe(false)
    expect(launch).toHaveBeenCalledTimes(1)

    // 3. Explicit useSharedReadiness: false forces a fresh launch probe.
    const freshResult = await checkBrowserReady({ useSharedReadiness: false })
    expect(freshResult.ready).toBe(true)
    expect(freshResult.reused).toBeUndefined()
    expect(launch).toHaveBeenCalledTimes(2)

    // 4. shareReadiness: true writes directly to process.env[BROWSER_READY_ENV] for worker reuse.
    setTempEnv(BROWSER_READY_ENV, undefined)
    const direct = await ensureBrowserReady({ shareReadiness: true })
    expect(direct.ready).toBe(true)
    expect(launch).toHaveBeenCalledTimes(3)
    expect(process.env[BROWSER_READY_ENV]).toBeDefined()

    const workerResult = await checkBrowserReady()
    expect(workerResult.ready).toBe(true)
    expect(workerResult.reused).toBe(true)
    expect(launch).toHaveBeenCalledTimes(3)
  })

  it('invalidates MOL_E2E_BROWSER_READY on browser/mode/cache/options mismatch, expired TTL, missing binary, corrupt JSON, and never leaks secrets', async () => {
    setTempEnv(BROWSER_READY_ENV, undefined)
    const close = vi.fn(async () => undefined)
    const launch = vi.spyOn(chromium, 'launch').mockResolvedValue({ close } as unknown as Browser)
    const tempDir = mkdtempSync(join(tmpdir(), 'mol-pw-shared-'))
    tempDirs.push(tempDir)
    const fakeBin = join(tempDir, 'chrome')
    writeFileSync(fakeBin, 'bin')
    vi.spyOn(chromium, 'executablePath').mockReturnValue(fakeBin)

    // Secret proxy password in launchOptions must NEVER appear in MOL_E2E_BROWSER_READY.
    const secretOpts = {
      launchOptions: {
        proxy: {
          server: 'http://proxy.local:8080',
          username: 'u',
          password: 'top-secret-password',
        },
        env: { API_SECRET: 'super-secret-token' },
      },
    }
    const withSecrets = await checkBrowserReady({ ...secretOpts, shareReadiness: true })
    expect(withSecrets.ready).toBe(true)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(process.env[BROWSER_READY_ENV]).not.toContain('top-secret-password')
    expect(process.env[BROWSER_READY_ENV]).not.toContain('super-secret-token')

    // Matching options reuse cleanly.
    const reusedSecret = await checkBrowserReady(secretOpts)
    expect(reusedSecret.reused).toBe(true)
    expect(launch).toHaveBeenCalledTimes(1)

    // Different headless mode (headed) must NOT reuse headless marker.
    const headed = await checkBrowserReady({ launchOptions: { headless: false } })
    expect(headed.reused).toBeUndefined()
    expect(launch).toHaveBeenCalledTimes(2)

    // Deleting the binary on disk invalidates the shared marker immediately.
    rmSync(fakeBin)
    const afterDelete = await checkBrowserReady(secretOpts)
    expect(afterDelete.reused).toBeUndefined()
    expect(launch).toHaveBeenCalledTimes(3)

    // Expired marker (>10 min old) and corrupt JSON are ignored safely (fail-closed).
    writeFileSync(fakeBin, 'bin')
    const validMarker = buildBrowserReadinessEnv(
      { ready: true, browser: 'chromium', headless: true, executablePath: fakeBin, summary: 'ok' },
      {},
      undefined,
    )
    const parsed = JSON.parse(validMarker) as { v: 1; entries: Array<{ ts: number }> }
    parsed.entries[0]!.ts = Date.now() - 15 * 60_000
    setTempEnv(BROWSER_READY_ENV, JSON.stringify(parsed))
    const afterExpiry = await checkBrowserReady()
    expect(afterExpiry.reused).toBeUndefined()
    expect(launch).toHaveBeenCalledTimes(4)

    setTempEnv(BROWSER_READY_ENV, '{corrupt json')
    const afterCorrupt = await checkBrowserReady()
    expect(afterCorrupt.reused).toBeUndefined()
    expect(launch).toHaveBeenCalledTimes(5)

    // Changing PLAYWRIGHT_BROWSERS_PATH invalidates marker from previous cache.
    setTempEnv(BROWSER_READY_ENV, validMarker)
    const otherCache = mkdtempSync(join(tmpdir(), 'mol-pw-other-cache-'))
    tempDirs.push(otherCache)
    setTempEnv('PLAYWRIGHT_BROWSERS_PATH', otherCache)
    const afterCacheChange = await checkBrowserReady()
    expect(afterCacheChange.reused).toBeUndefined()

    // Failed readiness result never writes a marker.
    expect(
      buildBrowserReadinessEnv(
        { ready: false, browser: 'chromium', summary: 'failed' },
        {},
        undefined,
      ),
    ).toBe('')
  })

  it('still enforces requireFfmpeg disk check when reusing a shared browser readiness marker', async () => {
    setTempEnv(BROWSER_READY_ENV, undefined)
    const dir = mkdtempSync(join(tmpdir(), 'mol-pw-shared-ff-'))
    tempDirs.push(dir)
    const cacheDir = join(dir, 'cache')
    mkdirSync(join(cacheDir, 'chromium-9999'), { recursive: true })
    const browserBin = join(cacheDir, 'chromium-9999', 'chrome')
    writeFileSync(browserBin, 'bin')
    const coreDir = join(dir, 'node_modules/playwright-core')
    mkdirSync(coreDir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pw-shared-ff' }))
    writeFileSync(
      join(coreDir, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.64.1', main: './index.cjs' }),
    )
    writeFileSync(
      join(coreDir, 'browsers.json'),
      JSON.stringify({
        browsers: [
          { name: 'chromium', revision: '9999' },
          { name: 'ffmpeg', revision: '1013' },
        ],
      }),
    )
    const launchLog = join(dir, 'launches.log')
    writeFileSync(
      join(coreDir, 'index.cjs'),
      `const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const exec = () => join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium-9999', 'chrome');
const b = {
  executablePath: exec,
  async launch() {
    appendFileSync(${JSON.stringify(launchLog)}, 'launch\\n');
    return { async close() {} };
  },
};
module.exports = { chromium: b, firefox: b, webkit: b };
`,
    )
    setTempEnv('PLAYWRIGHT_BROWSERS_PATH', cacheDir)

    // Probe once without ffmpeg and share readiness.
    const first = await checkBrowserReady({ cwd: dir, shareReadiness: true })
    expect(first.ready).toBe(true)
    expect(readFileSync(launchLog, 'utf8').trim().split('\n')).toHaveLength(1)

    // Reuse skips launch, yet requireFfmpeg: true STILL catches missing ffmpeg on disk!
    const missingFf = await checkBrowserReady({ cwd: dir, requireFfmpeg: true })
    expect(missingFf.ready).toBe(false)
    expect(missingFf.fixCommand).toBe('npx playwright install ffmpeg')
    expect(readFileSync(launchLog, 'utf8').trim().split('\n')).toHaveLength(1)
  })
})

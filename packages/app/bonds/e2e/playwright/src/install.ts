/**
 * Prepares Playwright's managed browsers before a local test worker can launch one.
 *
 * @module
 */

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'

import { type BrowserType, chromium, firefox, type LaunchOptions, webkit } from '@playwright/test'

import type {
  BrowserReadinessResult,
  CheckBrowserReadyOptions,
  EnsureBrowserReadyOptions,
  PlaywrightBrowserName,
} from './types.js'

const BROWSER_TYPES: Record<PlaywrightBrowserName, BrowserType> = { chromium, firefox, webkit }
const BROWSER_DISPLAY_NAMES: Record<PlaywrightBrowserName, string> = {
  chromium: 'Chromium',
  firefox: 'Firefox',
  webkit: 'WebKit',
}
const VALID_BROWSERS = new Set<string>(['chromium', 'firefox', 'webkit'])
/** Environment variable carrying verified readiness markers across processes within one invocation. */
export const BROWSER_READY_ENV = 'MOL_E2E_BROWSER_READY'
const SHARED_READINESS_TTL_MS = 10 * 60_000
const SHARED_READINESS_MAX_FUTURE_MS = 5_000
const SHARED_READINESS_MAX_ENTRIES = 16
const SHARED_READINESS_MAX_BYTES = 16_384
const INSTALL_TIMEOUT_MS = 240_000
const PROBE_TIMEOUT_MS = 60_000
const RESULT_WAIT_MS = INSTALL_TIMEOUT_MS + 10_000
const LIST_TIMEOUT_MS = 30_000
const INSPECTION_OPTIONS = new Set(['--dry-run', '--list', '--help', '-h'])
const SKIP_FAST_CHECK_OPTIONS = new Set([
  '--force',
  '--with-deps',
  '--deps-only',
  ...INSPECTION_OPTIONS,
])

const LOCAL_REQUIRE = createRequire(import.meta.url)

/** Resolve the canonical realpath of a module file when accessible. */
function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch (_error) {
    return filePath
  }
}

const LOCAL_PLAYWRIGHT_TEST_PATH: string | undefined = (() => {
  try {
    return safeRealpath(LOCAL_REQUIRE.resolve('@playwright/test'))
  } catch (_error) {
    return undefined
  }
})()

const LOCAL_PLAYWRIGHT_CORE_PKG: string | undefined = (() => {
  try {
    const fromTest = createRequire(LOCAL_REQUIRE.resolve('@playwright/test/package.json'))
    try {
      const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'))
      return safeRealpath(fromPlaywright.resolve('playwright-core/package.json'))
    } catch (_error) {
      return safeRealpath(fromTest.resolve('playwright-core/package.json'))
    }
  } catch (_error) {
    try {
      return safeRealpath(LOCAL_REQUIRE.resolve('playwright-core/package.json'))
    } catch (_nested) {
      return undefined
    }
  }
})()

const LOCAL_PLAYWRIGHT_CORE_PATH: string | undefined = (() => {
  if (!LOCAL_PLAYWRIGHT_CORE_PKG) return undefined
  try {
    return safeRealpath(createRequire(LOCAL_PLAYWRIGHT_CORE_PKG).resolve('playwright-core'))
  } catch (_error) {
    return undefined
  }
})()

const loadedRuntimeCaches = new Map<string, string>()

interface BrowserDescriptor {
  name?: unknown
  revision?: unknown
  revisionOverrides?: Record<string, unknown>
}

/** Whether any `revisionOverrides` key in Playwright's `browsers.json` targets this OS family. */
function hasPlatformRevisionOverride(overrides: Record<string, unknown> | undefined): boolean {
  if (!overrides || typeof overrides !== 'object') return false
  const keys = Object.keys(overrides)
  if (keys.length === 0) return false
  if (process.platform === 'darwin') return keys.some((k) => k.startsWith('mac'))
  if (process.platform === 'win32') return keys.some((k) => k.startsWith('win'))
  return keys.some((k) => /^(?:ubuntu|debian|linux)/.test(k))
}

/** Resolve `playwright-core/package.json` starting from a `@playwright/test` CLI path. */
function resolveCorePkgJsonFromCli(cliPath: string): string | undefined {
  try {
    const fromTest = createRequire(cliPath)
    try {
      const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'))
      return fromPlaywright.resolve('playwright-core/package.json')
    } catch (_error) {
      // Fallback when playwright-core is hoisted directly alongside @playwright/test.
      return fromTest.resolve('playwright-core/package.json')
    }
  } catch (_error) {
    return undefined
  }
}

/** Parse positional install targets (excluding CLI flags before `--`) from `playwright install` args. */
function parseInstallTargets(args: readonly string[]): string[] {
  const endOfOptions = args.indexOf('--')
  return args.filter(
    (arg, index) => (endOfOptions >= 0 && index > endOfOptions) || !arg.startsWith('-'),
  )
}

/**
 * Fast check whether the requested managed browsers already have Playwright's
 * `INSTALLATION_COMPLETE` marker in `cache`, reading `playwright-core/browsers.json`
 * directly without spawning `playwright install`.
 *
 * Avoids lock-file contention, 240s hangs on loaded sandboxes, and Playwright's
 * `install --only-shell` pruning pre-baked sibling browser symlinks when the
 * requested browser is already complete. Returns `false` whenever unsure so the
 * real Playwright CLI remains the fallback.
 */
async function alreadyInstalledInCache(command: string[], cache: string): Promise<boolean> {
  const installArgs = command.slice(3)
  const endOfOptions = installArgs.indexOf('--')
  const flagSlice = endOfOptions < 0 ? installArgs : installArgs.slice(0, endOfOptions)
  if (flagSlice.some((arg) => SKIP_FAST_CHECK_OPTIONS.has(arg))) return false
  const onlyShell = flagSlice.includes('--only-shell')
  const noShell = flagSlice.includes('--no-shell')
  const targets = parseInstallTargets(installArgs)
  if (targets.length === 0) return false

  const corePkgJson = resolveCorePkgJsonFromCli(command[1])
  if (!corePkgJson) {
    // Non-standard or mocked CLI layout without playwright-core: fall back to the CLI.
    return false
  }
  const browsersJsonPath = join(dirname(corePkgJson), 'browsers.json')

  let descriptors: BrowserDescriptor[]
  try {
    const parsed = JSON.parse(await readFile(browsersJsonPath, 'utf8')) as {
      browsers?: BrowserDescriptor[]
    }
    if (!Array.isArray(parsed.browsers)) return false
    descriptors = parsed.browsers
  } catch (_error) {
    // Unreadable browsers.json: fall back to the Playwright CLI.
    return false
  }

  const requiredNames: string[] = []
  for (const target of targets) {
    if (target === 'chromium') {
      if (onlyShell) requiredNames.push('chromium-headless-shell')
      else if (noShell) requiredNames.push('chromium')
      else requiredNames.push('chromium', 'chromium-headless-shell')
    } else if (
      target === 'chromium-headless-shell' ||
      target === 'firefox' ||
      target === 'webkit' ||
      target === 'ffmpeg'
    ) {
      requiredNames.push(target)
    } else {
      // Channels (chrome, msedge) or unknown targets go through the Playwright CLI.
      return false
    }
  }

  for (const name of requiredNames) {
    const entry = descriptors.find((b) => b.name === name)
    if (!entry || typeof entry.revision !== 'string' || !entry.revision) return false
    if (hasPlatformRevisionOverride(entry.revisionOverrides)) return false
    const dirName = `${name.replace(/-/g, '_')}-${entry.revision}`
    const location = join(cache, dirName)
    if (!(await installed(location))) return false
    if (name === 'ffmpeg' && !(await hasFfmpegExecutable(location))) return false
  }
  return true
}

/**
 * Exact Playwright-managed `ffmpeg` executable filename for the current platform
 * (matches `playwright-core`'s `EXECUTABLE_PATHS.ffmpeg` table).
 */
function ffmpegBinaryCandidates(): readonly string[] {
  if (process.platform === 'win32') return ['ffmpeg-win64.exe']
  if (process.platform === 'darwin') return ['ffmpeg-mac']
  return ['ffmpeg-linux']
}

/**
 * Whether `location` contains Playwright's required platform `ffmpeg` executable
 * (checking file type and POSIX execute permission, never trusting a stale
 * `INSTALLATION_COMPLETE` marker or generic binary name).
 */
async function hasFfmpegExecutable(location: string): Promise<boolean> {
  const mode = process.platform === 'win32' ? constants.F_OK : constants.X_OK
  for (const candidate of ffmpegBinaryCandidates()) {
    const fullPath = join(location, candidate)
    try {
      const info = await stat(fullPath)
      if (!info.isFile()) continue
      await access(fullPath, mode)
      return true
    } catch (_error) {
      // Candidate binary absent or not executable; try next candidate.
    }
  }
  return false
}

/**
 * Resolve the exact `ffmpeg-<revision>` cache directory from
 * `playwright-core/browsers.json`, when readable and without platform overrides.
 */
async function resolveRequiredFfmpegDir(
  cache: string,
  corePkgJson?: string,
): Promise<string | undefined> {
  if (!corePkgJson) return undefined
  try {
    const parsed = JSON.parse(
      await readFile(join(dirname(corePkgJson), 'browsers.json'), 'utf8'),
    ) as { browsers?: BrowserDescriptor[] }
    const entry = Array.isArray(parsed.browsers)
      ? parsed.browsers.find((b) => b.name === 'ffmpeg')
      : undefined
    if (
      entry &&
      typeof entry.revision === 'string' &&
      entry.revision &&
      !hasPlatformRevisionOverride(entry.revisionOverrides)
    ) {
      return join(cache, `ffmpeg-${entry.revision}`)
    }
  } catch (_error) {
    // Custom/mocked layout without readable browsers.json.
  }
  return undefined
}

/**
 * Whether `location` holds `INSTALLATION_COMPLETE`, treating missing or
 * inaccessible directories (`EACCES`, `EPERM`, `ENOTDIR`) as `false` so
 * unrelated locked cache entries never abort readiness or installation.
 */
async function hasInstalledMarkerSafe(location: string): Promise<boolean> {
  try {
    return await installed(location)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') return false
    throw error
  }
}

/**
 * Removes any stale `INSTALLATION_COMPLETE` marker inside a writable `ffmpeg-*`
 * cache directory whose required platform `ffmpeg` binary is absent, so a
 * subsequent `playwright install ... ffmpeg` (including combined browser +
 * ffmpeg installs) downloads `ffmpeg` instead of skipping it.
 *
 * When `browsers.json` resolves the exact required `ffmpeg-<revision>` directory,
 * ONLY that directory is inspected so unrelated or inaccessible sibling
 * `ffmpeg-*` revisions are never touched and never force unnecessary downloads.
 */
async function clearStaleFfmpegMarkers(
  cache: string,
  corePkgJson?: string,
): Promise<{ found: boolean; stillPresent: boolean }> {
  const requiredDir = await resolveRequiredFfmpegDir(cache, corePkgJson)
  let dirs: string[]
  if (requiredDir) {
    dirs = [requiredDir]
  } else {
    dirs = []
    try {
      const entries = await readdir(cache)
      for (const entry of entries) {
        if (/^ffmpeg(?:_.+_special)?-\d+$/.test(entry)) {
          dirs.push(join(cache, entry))
        }
      }
    } catch (_error) {
      // Cache directory does not exist yet or cannot be read.
    }
    // Without browsers.json, if any accessible ffmpeg-* dir already holds a valid
    // platform binary, leave unrelated directories untouched.
    for (const dir of dirs) {
      if (await hasFfmpegExecutable(dir)) {
        return { found: false, stillPresent: false }
      }
    }
  }

  let found = false
  let stillPresent = false
  for (const dir of dirs) {
    if (!(await hasInstalledMarkerSafe(dir))) continue
    if (await hasFfmpegExecutable(dir)) continue
    found = true
    try {
      await rm(join(dir, INSTALLED_MARKER), { force: true })
    } catch (_error) {
      // Removal failed (e.g. EACCES/EPERM); verify below whether the stale marker remains.
    }
    if (await hasInstalledMarkerSafe(dir)) {
      stillPresent = true
    }
  }
  return { found, stillPresent }
}

/**
 * The file Playwright writes into a browser's install location once the browser is complete
 * (playwright-core's `browserDirectoryToMarkerFilePath`). Its installer skips a browser that has it.
 */
const INSTALLED_MARKER = 'INSTALLATION_COMPLETE'

/** Read Playwright's environment setting, including the forms npm passes to scripts. */
function setting(name: string): string | undefined {
  return (
    process.env[name] ??
    process.env[`npm_config_${name.toLowerCase()}`] ??
    process.env[`npm_package_config_${name.toLowerCase()}`]
  )
}

/** A cache path, or Playwright's sentinel for browsers next to its own package. */
function cacheDirectory(from: string): string {
  const configured = setting('PLAYWRIGHT_BROWSERS_PATH')
  if (configured === '0') return configured
  let base: string
  switch (process.platform) {
    case 'darwin':
      base = join(homedir(), 'Library', 'Caches')
      break
    case 'win32':
      base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      break
    default:
      base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  }
  return resolve(from, configured || join(base, 'ms-playwright'))
}

/** The browser cache directory the statically imported Playwright runtime initialized with. */
const LOCAL_INITIAL_CACHE: string = (() => {
  const from = resolve(setting('INIT_CWD') || process.cwd())
  const configured = cacheDirectory(from)
  if (configured === '0' && LOCAL_PLAYWRIGHT_CORE_PKG) {
    return join(dirname(LOCAL_PLAYWRIGHT_CORE_PKG), '.local-browsers')
  }
  return configured
})()

/** Run the project's CLI, preserving both output streams and the last diagnostic line. */
function runInstall(command: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  process.stdout.write(`Molecule browser setup: playwright ${command.slice(2).join(' ')}\n`)
  return new Promise((resolveResult, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: INSTALL_TIMEOUT_MS,
    })
    let diagnostic = ''
    const copy = (input: NodeJS.ReadableStream, output: NodeJS.WritableStream): (() => void) => {
      let pending = ''
      const remember = (line: string): void => {
        const text = stripVTControlCharacters(line).trim()
        if (text && !text.startsWith('at ')) diagnostic = text
      }
      input.setEncoding('utf8')
      input.on('data', (chunk: string) => {
        output.write(chunk)
        const lines = (pending + chunk).split(/[\r\n]/)
        pending = lines.pop() ?? ''
        for (const line of lines) remember(line)
      })
      return () => remember(pending)
    }
    const finishStdout = copy(child.stdout, process.stdout)
    const finishStderr = copy(child.stderr, process.stderr)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      finishStdout()
      finishStderr()
      if (code === 0) resolveResult('')
      else
        resolveResult(
          `${signal ? `signal ${signal}` : `exit code ${code}`}. ${diagnostic || 'No installer diagnostic'}`,
        )
    })
  })
}

/**
 * Whether the cache exists and this process cannot write to it, such as a read-only mount.
 * Playwright's installer first takes a lock in the cache and retries it for ten minutes, so on such
 * a cache it can never succeed, even when every browser is already there. A missing cache is not
 * read-only: the installer creates it.
 */
async function readOnlyCache(cache: string): Promise<boolean> {
  try {
    await access(cache, constants.W_OK)
    return false
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return true
    if (code === 'ENOENT') return false
    throw error
  }
}

/** The locations `playwright install --dry-run` lists for the requested targets. */
function installLocations(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  // The --with-deps simulation can exit nonzero even when the browsers can launch.
  const installArgs = command.slice(3)
  const endOfOptions = installArgs.indexOf('--')
  const browserArgs = installArgs.filter(
    (arg, index) => arg !== '--with-deps' || (endOfOptions >= 0 && index > endOfOptions),
  )
  const args = [command[1], 'install', '--dry-run', ...browserArgs]
  return new Promise((resolveResult, reject) => {
    execFile(
      command[0],
      args,
      { cwd, env, encoding: 'utf8', timeout: LIST_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          // Playwright also prints CLI errors (such as invalid targets) to stdout.
          const diagnostic = stripVTControlCharacters(stdout).trim().split(/\r?\n/).at(-1)
          reject(
            diagnostic
              ? new Error(`${error.message.trim()}. ${diagnostic}`, { cause: error })
              : error,
          )
          return
        }
        resolveResult(
          [...stdout.matchAll(/^\s*Install location:\s*(.+?)\s*$/gm)].map(([, at]) => at),
        )
      },
    )
  })
}

/** Whether a browser's install location holds Playwright's completion marker. */
async function installed(location: string): Promise<boolean> {
  try {
    await access(join(location, INSTALLED_MARKER))
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * On a read-only cache, check that the requested browsers are complete instead of running an
 * installer that cannot take its lock there.
 *
 * @returns An empty string when every required download is complete, otherwise the diagnostic.
 */
async function checkReadOnlyCache(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  cache: string,
): Promise<string> {
  process.stdout.write(
    `Molecule browser setup: ${cache} is read-only, so checking it holds playwright ${command.slice(3).join(' ')}\n`,
  )
  const listsFfmpeg = command.slice(3).includes('ffmpeg')
  // Playwright adds FFmpeg to browser targets for video recording.
  const locations = (await installLocations(command, cwd, env)).filter(
    (location) => listsFfmpeg || !/^ffmpeg(?:_.+_special)?-\d+$/.test(basename(location)),
  )
  const missing: string[] = []
  for (const location of locations) {
    const isFfmpegLocation = /^ffmpeg(?:_.+_special)?-\d+$/.test(basename(location))
    const complete =
      (await installed(location)) && (!isFfmpegLocation || (await hasFfmpegExecutable(location)))
    if (!complete) missing.push(location)
  }
  if (locations.length && !missing.length) return ''
  const lacks = locations.length
    ? `it lacks ${missing.join(', ')}`
    : '`playwright install --dry-run` listed no install location to check'
  return (
    `the browser cache is read-only, so Playwright cannot install into it, and ${lacks}. ` +
    'Install the browser where the cache is writable, or set PLAYWRIGHT_BROWSERS_PATH to a writable cache'
  )
}

/** A runner ID shared by its workers, with Linux process start time to distinguish reused PIDs. */
async function runnerIdentity(): Promise<string> {
  const pid = process.ppid
  if (process.platform !== 'linux') return String(pid)
  // The command name can contain spaces and parentheses. Field 22 is the start time.
  const info = await readFile(`/proc/${pid}/stat`, 'utf8').catch((_error) => {
    // Some containers hide the parent from procfs. Siblings still have the same parent PID.
    return ''
  })
  const start = info
    .slice(info.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/)[19]
  return start ? `${pid}-${start}` : String(pid)
}

/** Elect one installer and atomically share its result, including failures, with later workers. */
async function shareResult(key: string, run: () => Promise<string>): Promise<string> {
  const user = createHash('sha256').update(homedir()).digest('hex').slice(0, 12)
  const root = join(tmpdir(), `molecule-playwright-${user}`)
  const dir = join(root, key)
  const result = join(dir, 'result')
  await mkdir(root, { recursive: true, mode: 0o700 })
  try {
    await mkdir(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const deadline = performance.now() + RESULT_WAIT_MS
    for (;;) {
      try {
        return await readFile(result, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (performance.now() >= deadline)
          throw new Error('Timed out waiting for the installer worker', { cause: error })
        await setTimeout(100)
      }
    }
  }

  const outcome = await run()
  const temp = join(dir, 'pending')
  await writeFile(temp, outcome, { mode: 0o600 })
  await rename(temp, result)
  // Bound leftover state from previous invocations. A concurrent run's marker has a different key.
  try {
    for (const entry of await readdir(root)) {
      if (!/^[a-f0-9]{64}$/.test(entry) || entry === key) continue
      const previous = join(root, entry)
      const time = await stat(previous)
      if (Date.now() - time.mtimeMs > 7 * 24 * 60 * 60_000)
        await rm(previous, { recursive: true, force: true })
    }
  } catch (_error) {
    // A concurrent install can remove a stale marker first.
  }
  return outcome
}

/**
 * Prepare the requested managed browser with the suite's own Playwright CLI. On a read-only
 * cache, check the required browser downloads. Workers and retries under one runner share the
 * outcome for the same cache, target and Playwright version.
 *
 * @param args - The arguments after `playwright install`.
 * @param cwd - The directory containing the suite's Playwright config, or the current directory.
 * @throws {Error} When setup fails, with the command, directory, cache and installer diagnostic.
 */
export async function installPlaywrightBrowser(
  args: readonly string[],
  cwd = process.cwd(),
): Promise<void> {
  const dir = resolve(cwd)
  let suiteRequire = createRequire(join(dir, 'package.json'))
  const command = [process.execPath, '@playwright/test/cli', 'install', ...args]
  let cache = setting('PLAYWRIGHT_BROWSERS_PATH') || 'default Playwright cache'
  const failure = (diagnostic: string): string =>
    `MOL_E2E_BROWSER_SETUP_FAILED: ${diagnostic}. Command ${JSON.stringify(command)} in cwd ${dir}, cache ${cache}`
  let outcome: string
  try {
    // Playwright resolves a relative cache from INIT_CWD or the runner's cwd, even when the
    // suite config is elsewhere. Preserve that base when running the installer in the suite.
    const runnerCwd = process.cwd()
    const from = resolve(setting('INIT_CWD') || runnerCwd)
    cache = cacheDirectory(from)
    try {
      command[1] = suiteRequire.resolve('@playwright/test/cli')
    } catch (error) {
      if (dir === runnerCwd || (error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
        throw error
      // A config can live outside the project that invoked Playwright, such as a temporary suite.
      suiteRequire = createRequire(join(runnerCwd, 'package.json'))
      command[1] = suiteRequire.resolve('@playwright/test/cli')
    }
    if (cache === '0') {
      // In strict layouts the suite can resolve @playwright/test but not its private dependencies.
      const fromTest = createRequire(command[1])
      const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'))
      cache = join(
        dirname(fromPlaywright.resolve('playwright-core/package.json')),
        '.local-browsers',
      )
    }
    const env = { ...process.env, ...(dir !== runnerCwd ? { INIT_CWD: from } : {}) }
    const run = async (): Promise<string> => {
      try {
        const endOfOptions = args.indexOf('--')
        const options = endOfOptions < 0 ? args : args.slice(0, endOfOptions)
        const inspectsOnly = options.some((arg) => INSPECTION_OPTIONS.has(arg))
        if (!inspectsOnly && (await alreadyInstalledInCache(command, cache))) {
          return ''
        }
        if (!inspectsOnly && (await readOnlyCache(cache))) {
          const diagnostic = await checkReadOnlyCache(command, dir, env, cache)
          return diagnostic ? failure(diagnostic) : ''
        }
        const targets = parseInstallTargets(args)
        const targetsFfmpeg = !inspectsOnly && (targets.length === 0 || targets.includes('ffmpeg'))
        const staleFfmpeg = targetsFfmpeg
          ? await clearStaleFfmpegMarkers(cache, resolveCorePkgJsonFromCli(command[1]))
          : { found: false, stillPresent: false }
        let diagnostic: string
        if (
          staleFfmpeg.stillPresent &&
          !options.includes('--force') &&
          targets.length === 1 &&
          targets[0] === 'ffmpeg'
        ) {
          diagnostic = await runInstall(
            [command[0], command[1], 'install', '--force', ...args],
            dir,
            env,
          )
        } else {
          diagnostic = await runInstall(command, dir, env)
          if (!diagnostic && staleFfmpeg.stillPresent && !options.includes('--force')) {
            diagnostic = await runInstall(
              [command[0], command[1], 'install', '--force', 'ffmpeg'],
              dir,
              env,
            )
          }
        }
        return diagnostic ? failure(diagnostic) : ''
      } catch (error) {
        return failure(String(error))
      }
    }
    if (process.env.TEST_WORKER_INDEX === undefined) outcome = await run()
    else {
      const { version } = suiteRequire('@playwright/test/package.json') as { version: string }
      const identity = await runnerIdentity()
      const key = createHash('sha256')
        .update(JSON.stringify([hostname(), identity, cache, args, version]))
        .digest('hex')
      outcome = await shareResult(key, run)
    }
  } catch (error) {
    outcome = failure(String(error))
  }
  if (outcome) throw new Error(outcome)
}

/** Resolve and validate the requested Playwright browser name. */
function resolveBrowserName(browser?: PlaywrightBrowserName): PlaywrightBrowserName {
  const name =
    browser ?? (process.env['MOL_E2E_BROWSER'] as PlaywrightBrowserName | undefined) ?? 'chromium'
  if (
    typeof name !== 'string' ||
    !VALID_BROWSERS.has(name) ||
    !Object.hasOwn(BROWSER_TYPES, name)
  ) {
    throw new Error(`unknown browser "${String(name)}": use chromium, firefox or webkit`)
  }
  return name as PlaywrightBrowserName
}

const BOX_RULE_LINE = /^[╔═╗║╚╝─━┌┐└┘│|+=-]+$/

/** Strip Unicode or ASCII box borders surrounding one line of Playwright diagnostic text. */
function stripBoxBorders(line: string): string {
  let text = line.trim()
  text = text.replace(/^[║│┃|]+\s*/, '').replace(/\s*[║│┃|]+$/, '')
  return text.trim()
}

/**
 * Extract missing Linux shared library filenames (e.g. `libnspr4.so`, `libnss3.so`)
 * from Playwright or dynamic linker launch error text, including Unicode and ASCII
 * boxed Playwright dependency messages.
 */
function parseMissingSharedLibs(message: string): string[] {
  const clean = stripVTControlCharacters(message)
  const libs: string[] = []
  const add = (lib: string): void => {
    const trimmed = lib.trim()
    if (trimmed && !libs.includes(trimmed)) libs.push(trimmed)
  }

  for (const match of clean.matchAll(/error while loading shared libraries:\s*([^\s:]+)/gi)) {
    add(match[1])
  }
  for (const match of clean.matchAll(
    /\b([A-Za-z0-9._+-]+\.so(?:\.[0-9A-Za-z._-]+)?):\s*cannot open shared object file/gi,
  )) {
    add(match[1])
  }

  const lines = clean.split(/\r?\n/)
  let inMissingBlock = false
  for (const rawLine of lines) {
    const trimmedRaw = rawLine.trim()
    if (trimmedRaw && BOX_RULE_LINE.test(trimmedRaw)) {
      if (inMissingBlock) inMissingBlock = false
      continue
    }
    const inner = stripBoxBorders(rawLine)
    const missingHeader = /Missing libraries:\s*(.*)$/i.exec(inner)
    if (missingHeader) {
      inMissingBlock = true
      const inlineRest = missingHeader[1]?.trim()
      if (inlineRest) {
        for (const match of inlineRest.matchAll(
          /\b([A-Za-z0-9._+-]+\.so(?:\.[0-9A-Za-z._-]+)?)\b/g,
        )) {
          add(match[1])
        }
      }
      continue
    }
    if (inMissingBlock) {
      if (!inner) continue
      const libMatch = /^(?:[-*•]\s+)?([A-Za-z0-9._+-]+\.so(?:\.[0-9A-Za-z._-]+)?)$/.exec(inner)
      if (libMatch) {
        add(libMatch[1])
      } else {
        inMissingBlock = false
      }
    }
  }
  return libs
}

/**
 * Return the concise tail of a captured CLI output (stripping ANSI codes and
 * download progress bar churn) for failure diagnostics.
 */
function formatCommandOutputTail(output: string, exitDiagnostic: string, maxLines = 10): string {
  const lines = stripVTControlCharacters(output)
    .split('\n')
    .map((line) => {
      const segments = line.split('\r')
      return (segments[segments.length - 1] ?? '').trim()
    })
    .filter((line) => line.length > 0 && !/^\|[■\s]+\|\s*\d+%/.test(line))
  const tail = lines.slice(-maxLines).join('\n')
  return tail ? `${exitDiagnostic}\n${tail}` : exitDiagnostic
}

/** Build the copy-pasteable `install-deps` command for the current platform/user. */
function installDepsFixCommand(browser: PlaywrightBrowserName): string {
  const needsSudo =
    process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() !== 0
  return `${needsSudo ? 'sudo ' : ''}npx playwright install-deps ${browser}`
}

/**
 * Wrap a Linux `playwright install-deps` remediation command so running it
 * bounds verbose apt/dnf output to the last 20 lines while preserving the real
 * exit status via `pipefail`.
 *
 * @param rawCommand - Raw remediation command (for example `sudo npx playwright install-deps chromium`).
 * @returns Exact bounded exit-preserving shell command.
 */
export function formatBoundedInstallDepsCommand(rawCommand: string): string {
  const trimmed = rawCommand.replace(/\s+/g, ' ').trim()
  if (!trimmed) return trimmed
  if (/(?:\|\s*tail\b|>\s*\/dev\/null|pipefail)/i.test(trimmed)) return trimmed
  const escaped = trimmed.replace(/'/g, "'\\''")
  return `bash -o pipefail -c '${escaped} 2>&1 | tail -n 20'`
}

const VERBOSE_LAUNCH_LOG_LINE =
  /^(?:Browser logs:|Call log:|={3,}\s*logs\s*={3,}|(?:-\s*)?<launching>(?:\s|$)|\[pid=\d+\]|pid=\d+\b)/i

/** Format a concise error diagnostic from a Playwright launch error without stack, box, or browser launch flag noise. */
function conciseLaunchError(message: string): string {
  const lines = stripVTControlCharacters(message)
    .split(/\r?\n/)
    .filter((raw) => {
      const trimmed = raw.trim()
      return trimmed.length > 0 && !BOX_RULE_LINE.test(trimmed)
    })
    .map(stripBoxBorders)
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith('at ') &&
        !BOX_RULE_LINE.test(line) &&
        !/^<3 Playwright Team/.test(line),
    )
  const signalLines = lines.filter((line) => !VERBOSE_LAUNCH_LOG_LINE.test(line))
  const chosen = signalLines.length > 0 ? signalLines : lines
  return chosen.slice(0, 6).join(' ').slice(0, 600)
}

/**
 * Classify a Playwright browser launch error into a structured
 * {@link BrowserReadinessResult}, normalizing boxed Playwright diagnostics,
 * extracting missing Linux `.so` libraries, and computing the exact remediation
 * command without escalating privileges.
 *
 * @param browser - Browser engine that failed to launch.
 * @param error - The thrown launch error.
 * @param options - Optional executable path and launch mode (`headless`).
 * @returns Structured readiness failure result.
 */
export function diagnoseBrowserLaunchError(
  browser: PlaywrightBrowserName,
  error: unknown,
  options: { executablePath?: string; headless?: boolean } = {},
): BrowserReadinessResult {
  const resolvedBrowser = resolveBrowserName(browser)
  const isHeadless = options.headless !== false
  const modeLabel = isHeadless ? 'headless' : 'headed'
  const rawMessage = error instanceof Error ? error.message : String(error)
  const clean = stripVTControlCharacters(rawMessage)
  const missingLibs = parseMissingSharedLibs(clean)
  const missingExecMatch = /Executable doesn't exist at ([^\r\n]+)/i.exec(clean)
  const reportedPath = missingExecMatch?.[1]?.trim() || options.executablePath
  const isMissingDeps =
    missingLibs.length > 0 ||
    /Host system is missing dependencies|missing libraries|install-deps/i.test(clean)
  const isMissingBinary =
    !isMissingDeps && /Executable doesn't exist|playwright install/i.test(clean)

  let fixCommand: string | undefined
  if (isMissingDeps) fixCommand = installDepsFixCommand(resolvedBrowser)
  else if (isMissingBinary) fixCommand = `npx playwright install ${resolvedBrowser}`

  const conciseError = conciseLaunchError(clean)
  const summary = isMissingDeps
    ? `Playwright ${resolvedBrowser} cannot launch: missing shared libraries${missingLibs.length ? ` (${missingLibs.join(', ')})` : ''}.`
    : isMissingBinary
      ? `Playwright ${resolvedBrowser} executable is not installed.`
      : `Playwright ${resolvedBrowser} failed ${modeLabel} launch check.`

  return {
    ready: false,
    browser: resolvedBrowser,
    headless: isHeadless,
    ...(reportedPath ? { executablePath: reportedPath } : {}),
    ...(missingLibs.length > 0 ? { missingLibs } : {}),
    ...(fixCommand ? { fixCommand } : {}),
    error: conciseError,
    summary,
  }
}

/**
 * Format a failed {@link BrowserReadinessResult} into a single crisp, bounded
 * `MOL_E2E_BROWSER_SETUP_FAILED` diagnostic string suitable for global-setup,
 * E2E fixtures, and CLI preflights.
 *
 * For missing Linux shared libraries, emits a 3-line remediation error naming
 * the missing libraries and exact bounded `install-deps` command without
 * appending raw browser launch logs or invoking `sudo`.
 *
 * @param result - Structured readiness failure.
 * @returns Bounded multi-line diagnostic string.
 */
export function formatBrowserReadinessError(result: BrowserReadinessResult): string {
  const displayName = BROWSER_DISPLAY_NAMES[result.browser] ?? result.browser
  const isMissingDeps =
    Boolean(result.missingLibs?.length) || Boolean(result.fixCommand?.includes('install-deps'))

  if (isMissingDeps) {
    const libs = result.missingLibs ?? []
    const shownLibs = libs.slice(0, 6)
    const extraCount = libs.length - shownLibs.length
    const libsText =
      shownLibs.length > 0
        ? `: ${shownLibs.join(', ')}${extraCount > 0 ? ` (+${extraCount} more)` : ''}`
        : ''
    const rawFix = result.fixCommand ?? installDepsFixCommand(result.browser)
    const boundedFix = formatBoundedInstallDepsCommand(rawFix)
    return [
      `MOL_E2E_BROWSER_SETUP_FAILED: ${displayName} cannot start. Linux shared libraries are missing${libsText}.`,
      `Run with administrator approval: ${boundedFix}`,
      'Then rerun npm run test:e2e.',
    ].join('\n')
  }

  const isMissingBinary = Boolean(result.fixCommand?.includes('playwright install'))
  if (isMissingBinary && result.fixCommand) {
    return [
      `MOL_E2E_BROWSER_SETUP_FAILED: ${result.summary}`,
      `Run: ${result.fixCommand}`,
      'Then rerun npm run test:e2e.',
    ].join('\n')
  }

  const lines = [`MOL_E2E_BROWSER_SETUP_FAILED: ${result.summary}`]
  if (result.fixCommand) lines.push(`Run: ${result.fixCommand}`)
  if (result.error) {
    const detail = conciseLaunchError(result.error).slice(0, 240).trim()
    if (detail && detail !== result.summary) lines.push(detail)
  }
  return lines.join('\n')
}

/** Check whether a file path exists on disk. */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK)
    return true
  } catch (_error) {
    // Missing or inaccessible executable path.
    return false
  }
}

interface SharedReadinessEntry {
  browser: PlaywrightBrowserName
  headless: boolean
  cache: string
  runtime: string
  launchHash: string
  executablePath?: string
  ts: number
}

interface SharedReadinessPayload {
  v: 1
  entries: SharedReadinessEntry[]
}

/** Recursively canonicalize JSON-safe values so equal launch option objects hash identically regardless of key order. */
function canonicalJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) throw new TypeError('Circular launchOptions')
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item, seen))
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key]
    if (entry !== undefined) out[key] = canonicalJsonValue(entry, seen)
  }
  return out
}

/** Compute a one-way SHA-256 digest of launch options (never storing secrets or credentials in env). */
function hashLaunchOptions(launchOpts: LaunchOptions): string | undefined {
  try {
    const canonical = JSON.stringify(canonicalJsonValue(launchOpts))
    return createHash('sha256').update(canonical).digest('hex').slice(0, 24)
  } catch (_error) {
    return undefined
  }
}

/** Parse valid, non-expired entries from a `MOL_E2E_BROWSER_READY` env value. */
function parseSharedReadinessEntries(
  raw: string | undefined,
  now = Date.now(),
): SharedReadinessEntry[] {
  if (!raw || raw.length > SHARED_READINESS_MAX_BYTES) return []
  try {
    const parsed = JSON.parse(raw) as Partial<SharedReadinessPayload>
    if (parsed?.v !== 1 || !Array.isArray(parsed.entries)) return []
    const valid: SharedReadinessEntry[] = []
    for (const item of parsed.entries) {
      if (!item || typeof item !== 'object') continue
      if (
        typeof item.browser !== 'string' ||
        !VALID_BROWSERS.has(item.browser) ||
        typeof item.headless !== 'boolean' ||
        typeof item.cache !== 'string' ||
        typeof item.runtime !== 'string' ||
        typeof item.launchHash !== 'string' ||
        typeof item.ts !== 'number' ||
        !Number.isFinite(item.ts)
      ) {
        continue
      }
      const age = now - item.ts
      if (age > SHARED_READINESS_TTL_MS || age < -SHARED_READINESS_MAX_FUTURE_MS) continue
      valid.push({
        browser: item.browser as PlaywrightBrowserName,
        headless: item.headless,
        cache: item.cache,
        runtime: item.runtime,
        launchHash: item.launchHash,
        ...(typeof item.executablePath === 'string' && item.executablePath
          ? { executablePath: item.executablePath }
          : {}),
        ts: item.ts,
      })
    }
    return valid
  } catch (_error) {
    return []
  }
}

/** Merge a verified entry into a serialized `MOL_E2E_BROWSER_READY` env payload. */
function serializeSharedReadinessEntry(
  entry: SharedReadinessEntry,
  existingRaw: string | undefined,
): string {
  const existing = parseSharedReadinessEntries(existingRaw, entry.ts)
  const filtered = existing.filter(
    (item) =>
      !(
        item.browser === entry.browser &&
        item.headless === entry.headless &&
        item.cache === entry.cache &&
        item.runtime === entry.runtime &&
        item.launchHash === entry.launchHash
      ),
  )
  filtered.push(entry)
  const bounded = filtered.slice(-SHARED_READINESS_MAX_ENTRIES)
  const payload: SharedReadinessPayload = { v: 1, entries: bounded }
  return JSON.stringify(payload)
}

/**
 * Build an updated `MOL_E2E_BROWSER_READY` environment value from a verified
 * readiness result so a parent command (such as CLI `check`) can pass it to a
 * child test runner (`npm run test:e2e` -> `global-setup`) without mutating
 * the parent's `process.env`.
 *
 * Returns `existingValue ?? ''` unchanged when `result.ready` is `false` or
 * when `launchOptions` cannot be deterministically hashed.
 *
 * @param result - Verified readiness result from {@link checkBrowserReady} or {@link ensureBrowserReady}.
 * @param options - Options matching the probe that produced `result`.
 * @param existingValue - Optional existing `MOL_E2E_BROWSER_READY` value to merge into.
 * @returns Serialized `MOL_E2E_BROWSER_READY` value for child process env.
 */
export function buildBrowserReadinessEnv(
  result: BrowserReadinessResult,
  options: Pick<CheckBrowserReadyOptions, 'browser' | 'cwd' | 'launchOptions'> = {},
  existingValue?: string,
): string {
  if (!result.ready) return existingValue ?? ''
  const browser = resolveBrowserName(options.browser ?? result.browser)
  const launchOpts: LaunchOptions = {
    headless: result.headless !== false,
    ...options.launchOptions,
  }
  const isHeadless = launchOpts.headless !== false
  const launchHash = hashLaunchOptions(launchOpts)
  if (!launchHash) return existingValue ?? ''
  const installation = resolveProjectInstallation(options.cwd ?? process.cwd())
  const runtime = installation.isLocalRuntime ? 'local' : (installation.realRuntimePath ?? 'local')
  return serializeSharedReadinessEntry(
    {
      browser,
      headless: isHeadless,
      cache: installation.cache,
      runtime,
      launchHash,
      ...(result.executablePath ? { executablePath: result.executablePath } : {}),
      ts: Date.now(),
    },
    existingValue,
  )
}

/** Look up a matching, unexpired, on-disk-verified entry in `MOL_E2E_BROWSER_READY`. */
async function matchSharedReadiness(
  installation: ResolvedPlaywrightInstallation,
  browser: PlaywrightBrowserName,
  isHeadless: boolean,
  launchHash: string | undefined,
  requestedExecutablePath: string | undefined,
): Promise<SharedReadinessEntry | undefined> {
  if (!launchHash) return undefined
  const runtime = installation.isLocalRuntime ? 'local' : (installation.realRuntimePath ?? 'local')
  const entries = parseSharedReadinessEntries(process.env[BROWSER_READY_ENV])
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (
      entry.browser !== browser ||
      entry.headless !== isHeadless ||
      entry.cache !== installation.cache ||
      entry.runtime !== runtime ||
      entry.launchHash !== launchHash
    ) {
      continue
    }
    if (requestedExecutablePath && entry.executablePath !== requestedExecutablePath) continue
    if (entry.executablePath && !(await pathExists(entry.executablePath))) continue
    return entry
  }
  return undefined
}

interface ResolvedPlaywrightInstallation {
  dir: string
  cliPath?: string
  corePkgJson?: string
  runtimePath?: string
  realRuntimePath?: string
  runtimeResolutionError?: string
  isLocalRuntime: boolean
  cache: string
  env: NodeJS.ProcessEnv
}

/** Try to resolve Playwright's CLI, playwright-core package, and browser runtime entry from one base dir. */
function resolveInstallationFrom(baseDir: string): {
  cliPath?: string
  corePkgJson?: string
  runtimePath?: string
  runtimeResolutionError?: string
} {
  const req = createRequire(join(baseDir, 'package.json'))
  let cliPath: string | undefined
  let corePkgJson: string | undefined
  let runtimePath: string | undefined
  let runtimeResolutionError: string | undefined

  try {
    cliPath = req.resolve('@playwright/test/cli')
  } catch (_error) {
    cliPath = undefined
  }

  if (cliPath) {
    const fromTest = createRequire(cliPath)
    try {
      const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'))
      corePkgJson = fromPlaywright.resolve('playwright-core/package.json')
    } catch (_error) {
      try {
        corePkgJson = fromTest.resolve('playwright-core/package.json')
      } catch (_nested) {
        corePkgJson = undefined
      }
    }
  }

  if (!corePkgJson) {
    try {
      corePkgJson = req.resolve('playwright-core/package.json')
    } catch (_error) {
      corePkgJson = undefined
    }
  }

  // Prefer playwright-core directly (the pure browser launcher runtime) before
  // @playwright/test, because loading a second @playwright/test runner in the
  // same process conflicts with Playwright Test's singleton guard.
  if (corePkgJson) {
    try {
      runtimePath = createRequire(corePkgJson).resolve('.')
    } catch (error) {
      runtimeResolutionError = error instanceof Error ? error.message : String(error)
    }
  }

  if (!runtimePath && !runtimeResolutionError) {
    try {
      runtimePath = req.resolve('playwright-core')
    } catch (_error) {
      try {
        runtimePath = req.resolve('@playwright/test')
      } catch (testError) {
        const code = (testError as NodeJS.ErrnoException | undefined)?.code
        if (cliPath && code && code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
          runtimeResolutionError =
            testError instanceof Error ? testError.message : String(testError)
        } else {
          try {
            runtimePath = req.resolve('playwright')
          } catch (_last) {
            runtimePath = undefined
          }
        }
      }
    }
  }

  return { cliPath, corePkgJson, runtimePath, runtimeResolutionError }
}

/**
 * Resolve Playwright's CLI, browser runtime module, browser cache directory,
 * and child env from the same project installation (`cwd` -> runner cwd -> local fallback).
 */
function resolveProjectInstallation(cwd: string): ResolvedPlaywrightInstallation {
  const dir = resolve(cwd)
  const runnerCwd = process.cwd()
  const from = resolve(setting('INIT_CWD') || runnerCwd)

  const fromDir = resolveInstallationFrom(dir)
  const dirHasOwnInstall = Boolean(
    fromDir.cliPath || fromDir.corePkgJson || fromDir.runtimePath || fromDir.runtimeResolutionError,
  )
  const dirHasOwnRuntime = Boolean(
    fromDir.corePkgJson || fromDir.runtimePath || fromDir.runtimeResolutionError,
  )
  const fromRunner =
    dir !== runnerCwd && !dirHasOwnInstall ? resolveInstallationFrom(runnerCwd) : {}
  const runnerHasOwnRuntime = Boolean(
    fromRunner.corePkgJson || fromRunner.runtimePath || fromRunner.runtimeResolutionError,
  )

  const cliPath = fromDir.cliPath ?? fromRunner.cliPath
  const corePkgJson = dirHasOwnRuntime ? fromDir.corePkgJson : fromRunner.corePkgJson
  const runtimeResolutionError = dirHasOwnRuntime
    ? fromDir.runtimeResolutionError
    : fromRunner.runtimeResolutionError
  const runtimePath = dirHasOwnRuntime
    ? fromDir.runtimePath
    : runnerHasOwnRuntime
      ? fromRunner.runtimePath
      : (LOCAL_PLAYWRIGHT_CORE_PATH ?? LOCAL_PLAYWRIGHT_TEST_PATH)
  const realRuntimePath = runtimePath ? safeRealpath(runtimePath) : undefined
  const isLocalRuntime =
    !dirHasOwnRuntime && !runnerHasOwnRuntime
      ? true
      : Boolean(
          realRuntimePath &&
          (realRuntimePath === LOCAL_PLAYWRIGHT_TEST_PATH ||
            realRuntimePath === LOCAL_PLAYWRIGHT_CORE_PATH),
        )

  let cache = cacheDirectory(from)
  if (cache === '0') {
    const pkgForLocalCache =
      corePkgJson ??
      (dirHasOwnInstall ? (fromDir.runtimePath ?? fromDir.cliPath) : LOCAL_PLAYWRIGHT_CORE_PKG)
    if (pkgForLocalCache) {
      cache = join(dirname(pkgForLocalCache), '.local-browsers')
    }
  }

  const env = { ...process.env, ...(dir !== runnerCwd ? { INIT_CWD: from } : {}) }
  return {
    dir,
    cliPath,
    corePkgJson,
    runtimePath,
    realRuntimePath,
    runtimeResolutionError,
    isLocalRuntime,
    cache,
    env,
  }
}

/** Resolve Playwright's CLI entrypoint, browser cache directory, and child env for a directory. */
function resolveCliEnvironment(cwd: string): {
  dir: string
  cliPath: string
  cache: string
  env: NodeJS.ProcessEnv
} {
  const resolved = resolveProjectInstallation(cwd)
  if (!resolved.cliPath) {
    throw new Error(`Cannot resolve @playwright/test/cli from ${resolved.dir}`)
  }
  return {
    dir: resolved.dir,
    cliPath: resolved.cliPath,
    cache: resolved.cache,
    env: resolved.env,
  }
}

/** Run a Playwright CLI subcommand silently, capturing output for failure tail reporting only. */
function runCommandQuiet(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; exitDiagnostic: string; output: string }> {
  return new Promise((resolveResult) => {
    let settled = false
    const finish = (result: { ok: boolean; exitDiagnostic: string; output: string }): void => {
      if (settled) return
      settled = true
      resolveResult(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command[0], command.slice(1), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: INSTALL_TIMEOUT_MS,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      finish({ ok: false, exitDiagnostic: `spawn error: ${msg}`, output: '' })
      return
    }

    let output = ''
    const collect = (chunk: string): void => {
      output += chunk
      if (output.length > 131_072) output = output.slice(-65_536)
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.on('error', (error) => {
      const msg = error instanceof Error ? error.message : String(error)
      finish({ ok: false, exitDiagnostic: `spawn error: ${msg}`, output })
    })
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, exitDiagnostic: '', output })
      } else {
        finish({
          ok: false,
          exitDiagnostic: signal ? `terminated by signal ${signal}` : `exit code ${code}`,
          output,
        })
      }
    })
  })
}

const SUBPROCESS_PROBE_SCRIPT = `
const { accessSync, constants } = require('node:fs');
(async () => {
  let executablePath;
  let instance;
  try {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    const payload = JSON.parse(raw || '{}');
    const runtimePath = payload.runtimePath;
    const browserName = payload.browser;
    const launchOptions = payload.launchOptions || {};
    const mod = require(runtimePath);
    const browserType = mod && Object.prototype.hasOwnProperty.call(mod, browserName) ? mod[browserName] : undefined;
    if (!browserType || typeof browserType.launch !== 'function') {
      throw new Error('Resolved Playwright runtime does not export ' + browserName);
    }
    executablePath = launchOptions.executablePath;
    if (!executablePath && typeof browserType.executablePath === 'function') {
      try { executablePath = browserType.executablePath(); } catch (_e) { executablePath = undefined; }
    }
    instance = await browserType.launch(launchOptions);
    let verifiedPath;
    if (executablePath) {
      try { accessSync(executablePath, constants.F_OK); verifiedPath = executablePath; } catch (_e) { verifiedPath = undefined; }
    }
    process.stdout.write(JSON.stringify({ ok: true, executablePath: verifiedPath }));
  } catch (error) {
    process.stdout.write(JSON.stringify({
      ok: false,
      executablePath,
      error: error instanceof Error ? error.message : String(error),
    }));
  } finally {
    if (instance && typeof instance.close === 'function') {
      await instance.close().catch(() => undefined);
    }
  }
})();
`

/**
 * Probe browser launch readiness in a fresh Node subprocess so Playwright
 * evaluates `PLAYWRIGHT_BROWSERS_PATH` and `INIT_CWD` against the current env
 * rather than a stale module-load cache. Launch options are sent over stdin
 * so sensitive values (such as proxy credentials or launch env vars) never
 * appear in subprocess argv or process listings.
 */
function probeBrowserInSubprocess(
  runtimePath: string,
  browser: PlaywrightBrowserName,
  launchOpts: LaunchOptions,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; executablePath?: string; error?: string }> {
  let payload: string
  try {
    payload = JSON.stringify({ runtimePath, browser, launchOptions: launchOpts })
  } catch (error) {
    return Promise.resolve({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return new Promise((resolveResult) => {
    let settled = false
    const finish = (result: { ok: boolean; executablePath?: string; error?: string }): void => {
      if (settled) return
      settled = true
      resolveResult(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(process.execPath, ['-e', SUBPROCESS_PROBE_SCRIPT], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: PROBE_TIMEOUT_MS,
      })
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }

    child.stdin?.on('error', (_stdinError) => {
      // Ignore EPIPE when the probe exits before draining stdin; close reports the real error.
    })
    child.stdin?.end(payload, 'utf8')

    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
    })
    child.on('close', (code, signal) => {
      const trimmed = stdout.trim()
      if (trimmed) {
        const lastLine = trimmed.split(/\r?\n/).at(-1) ?? trimmed
        try {
          const parsed = JSON.parse(lastLine) as {
            ok?: unknown
            executablePath?: unknown
            error?: unknown
          }
          finish({
            ok: parsed.ok === true,
            ...(typeof parsed.executablePath === 'string'
              ? { executablePath: parsed.executablePath }
              : {}),
            ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
          })
          return
        } catch (_error) {
          // Fall through to process exit diagnostic below.
        }
      }
      const reason = signal ? `terminated by signal ${signal}` : `exit code ${code}`
      finish({
        ok: false,
        error: stderr.trim() || trimmed || `Browser readiness probe failed (${reason})`,
      })
    })
  })
}

/** Load `{ chromium, firefox, webkit }` from a resolved project Playwright module, returning any load error explicitly. */
function loadBrowserTypeFromModule(
  runtimePath: string,
  browser: PlaywrightBrowserName,
): { browserType?: BrowserType; error?: string } {
  try {
    const mod = createRequire(runtimePath)(runtimePath) as Record<string, unknown> | null
    if (!mod || typeof mod !== 'object' || !Object.hasOwn(mod, browser)) {
      return {
        error: `Resolved Playwright runtime at ${runtimePath} does not export "${browser}".`,
      }
    }
    const candidate = mod[browser] as Partial<BrowserType> | undefined
    if (candidate && typeof candidate.launch === 'function') {
      return { browserType: candidate as BrowserType }
    }
    return {
      error: `Resolved Playwright runtime at ${runtimePath} exports "${browser}" without a launch() method.`,
    }
  } catch (error) {
    return {
      error: `Failed to load Playwright runtime at ${runtimePath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Check whether Playwright's managed `ffmpeg` executable actually exists in
 * `installation.cache` (never accepting a stale `INSTALLATION_COMPLETE` marker
 * when the binary itself is missing).
 */
async function checkFfmpegInCache(
  installation: ResolvedPlaywrightInstallation,
): Promise<{ ready: boolean; expectedLocation?: string; staleMarker?: boolean }> {
  const corePkgJson =
    installation.corePkgJson ??
    (installation.isLocalRuntime ? LOCAL_PLAYWRIGHT_CORE_PKG : undefined)
  const expectedLocation = await resolveRequiredFfmpegDir(installation.cache, corePkgJson)
  if (expectedLocation) {
    if (await hasFfmpegExecutable(expectedLocation)) {
      return { ready: true, expectedLocation }
    }
    return {
      ready: false,
      expectedLocation,
      staleMarker: await hasInstalledMarkerSafe(expectedLocation),
    }
  }

  let staleLocation: string | undefined
  try {
    const entries = await readdir(installation.cache)
    for (const entry of entries) {
      if (!/^ffmpeg(?:_.+_special)?-\d+$/.test(entry)) continue
      const candidateDir = join(installation.cache, entry)
      if (await hasFfmpegExecutable(candidateDir)) {
        return { ready: true, expectedLocation: candidateDir }
      }
      if (!staleLocation && (await hasInstalledMarkerSafe(candidateDir))) {
        staleLocation = candidateDir
      }
    }
  } catch (_error) {
    // Cache directory does not exist yet or cannot be read.
  }
  return {
    ready: false,
    expectedLocation: staleLocation ?? join(installation.cache, 'ffmpeg'),
    staleMarker: Boolean(staleLocation),
  }
}

/** Build the structured result returned when the browser launched cleanly, checking ffmpeg if requested. */
async function finalizeReadyResult(
  installation: ResolvedPlaywrightInstallation,
  browser: PlaywrightBrowserName,
  isHeadless: boolean,
  verifiedPath: string | undefined,
  requireFfmpeg: boolean,
  meta: {
    reused?: boolean
    shareReadiness?: boolean
    launchHash?: string
  } = {},
): Promise<BrowserReadinessResult> {
  const modeLabel = isHeadless ? 'headless' : 'headed'
  if (requireFfmpeg) {
    const ffmpeg = await checkFfmpegInCache(installation)
    if (!ffmpeg.ready) {
      const fixCommand = ffmpeg.staleMarker
        ? 'npx playwright install --force ffmpeg'
        : 'npx playwright install ffmpeg'
      return {
        ready: false,
        browser,
        headless: isHeadless,
        ...(verifiedPath ? { executablePath: verifiedPath } : {}),
        fixCommand,
        error: `Playwright ffmpeg executable is missing at ${ffmpeg.expectedLocation ?? installation.cache} (required for video recording).`,
        summary: `Playwright ${browser} launched, but ffmpeg is missing for video recording. Run: ${fixCommand}`,
      }
    }
  }
  if (meta.shareReadiness && meta.launchHash) {
    const runtime = installation.isLocalRuntime
      ? 'local'
      : (installation.realRuntimePath ?? 'local')
    process.env[BROWSER_READY_ENV] = serializeSharedReadinessEntry(
      {
        browser,
        headless: isHeadless,
        cache: installation.cache,
        runtime,
        launchHash: meta.launchHash,
        ...(verifiedPath ? { executablePath: verifiedPath } : {}),
        ts: Date.now(),
      },
      process.env[BROWSER_READY_ENV],
    )
  }
  return {
    ready: true,
    browser,
    headless: isHeadless,
    ...(verifiedPath ? { executablePath: verifiedPath } : {}),
    ...(meta.reused ? { reused: true } : {}),
    summary: meta.reused
      ? `Playwright ${browser} is ready (${modeLabel} launch verified; reused from invocation).`
      : `Playwright ${browser} is ready (${modeLabel} launch verified).`,
  }
}

/**
 * Verify that the requested Playwright browser binary exists AND can actually
 * launch in the requested mode (default headless: `launch({ headless: true })`
 * followed by `.close()`), resolving the Playwright runtime and browser cache
 * from the same `cwd` project installation.
 *
 * Catches missing browser executables as well as missing Linux shared libraries
 * (`libnspr4.so`, `libnss3.so`, etc.) and returns a concise structured result
 * with remediation metadata. When `MOL_E2E_BROWSER_READY` already carries a
 * matching, fresh, on-disk-verified marker from earlier in the same invocation
 * (and `useSharedReadiness !== false`), skips the duplicate launch probe.
 *
 * @param options - Optional browser name, project `cwd`, launch options, and shared-readiness flags.
 * @returns Structured readiness result (`ready`, `browser`, `headless`, `executablePath`, `missingLibs`, `fixCommand`, `error`, `summary`, `reused`).
 */
export async function checkBrowserReady(
  options: CheckBrowserReadyOptions = {},
): Promise<BrowserReadinessResult> {
  const browser = resolveBrowserName(options.browser)
  const launchOpts: LaunchOptions = { headless: true, ...options.launchOptions }
  const isHeadless = launchOpts.headless !== false
  const modeLabel = isHeadless ? 'headless' : 'headed'
  const requireFfmpeg = options.requireFfmpeg === true
  const useSharedReadiness = options.useSharedReadiness !== false
  const shareReadiness = options.shareReadiness === true
  const cwd = options.cwd ?? process.cwd()
  const installation = resolveProjectInstallation(cwd)

  const launchHash = hashLaunchOptions(launchOpts)
  const canSerializeLaunchOpts = launchHash !== undefined

  if (useSharedReadiness && launchHash) {
    const shared = await matchSharedReadiness(
      installation,
      browser,
      isHeadless,
      launchHash,
      options.launchOptions?.executablePath,
    )
    if (shared) {
      return finalizeReadyResult(
        installation,
        browser,
        isHeadless,
        shared.executablePath,
        requireFfmpeg,
        { reused: true, shareReadiness, launchHash },
      )
    }
  }

  // Always isolate a non-local project's Playwright runtime in a clean subprocess
  // (when launchOptions are JSON-serializable) so two Playwright installations
  // never collide on process singletons or cached PLAYWRIGHT_BROWSERS_PATH, and
  // also isolate when PLAYWRIGHT_BROWSERS_PATH changed after local module load.
  const loadedCache = installation.isLocalRuntime
    ? LOCAL_INITIAL_CACHE
    : installation.realRuntimePath
      ? loadedRuntimeCaches.get(installation.realRuntimePath)
      : undefined
  const cacheChangedForLoadedRuntime =
    loadedCache !== undefined && loadedCache !== installation.cache
  const shouldProbeInSubprocess =
    Boolean(installation.runtimePath) &&
    canSerializeLaunchOpts &&
    (!installation.isLocalRuntime ||
      (cacheChangedForLoadedRuntime && !options.launchOptions?.executablePath))

  if (shouldProbeInSubprocess && installation.runtimePath) {
    const probed = await probeBrowserInSubprocess(
      installation.runtimePath,
      browser,
      launchOpts,
      installation.dir,
      installation.env,
    )
    if (probed.ok) {
      return finalizeReadyResult(
        installation,
        browser,
        isHeadless,
        probed.executablePath,
        requireFfmpeg,
        { shareReadiness, launchHash },
      )
    }
    return diagnoseBrowserLaunchError(
      browser,
      probed.error ?? `Playwright ${browser} failed ${modeLabel} launch check.`,
      { executablePath: probed.executablePath, headless: isHeadless },
    )
  }

  let browserType: BrowserType = BROWSER_TYPES[browser]
  if (!installation.isLocalRuntime) {
    if (!installation.runtimePath) {
      const detail =
        installation.runtimeResolutionError ??
        `Could not resolve Playwright runtime from ${installation.dir}.`
      return {
        ready: false,
        browser,
        headless: isHeadless,
        error: detail,
        summary: `Playwright ${browser} failed ${modeLabel} launch check: could not load project Playwright runtime.`,
      }
    }
    const loaded = loadBrowserTypeFromModule(installation.runtimePath, browser)
    if (!loaded.browserType) {
      return {
        ready: false,
        browser,
        headless: isHeadless,
        error:
          loaded.error ??
          `Could not load "${browser}" from project Playwright runtime at ${installation.runtimePath}.`,
        summary: `Playwright ${browser} failed ${modeLabel} launch check: could not load project Playwright runtime.`,
      }
    }
    browserType = loaded.browserType
    if (installation.realRuntimePath) {
      loadedRuntimeCaches.set(installation.realRuntimePath, installation.cache)
    }
  }

  let executablePath: string | undefined = options.launchOptions?.executablePath
  if (!executablePath && typeof browserType.executablePath === 'function') {
    try {
      executablePath = browserType.executablePath()
    } catch (_error) {
      // executablePath() can throw for unsupported channels or platforms; launch() will diagnose.
      executablePath = undefined
    }
  }

  let instance: Awaited<ReturnType<typeof browserType.launch>> | undefined
  let verifiedPath: string | undefined
  try {
    instance = await browserType.launch(launchOpts)
    verifiedPath = executablePath && (await pathExists(executablePath)) ? executablePath : undefined
  } catch (error) {
    return diagnoseBrowserLaunchError(browser, error, {
      executablePath,
      headless: isHeadless,
    })
  } finally {
    if (instance) {
      await instance.close().catch((_error) => {
        // Best-effort teardown of probe browser instance.
        return undefined
      })
    }
  }
  return finalizeReadyResult(installation, browser, isHeadless, verifiedPath, requireFfmpeg, {
    shareReadiness,
    launchHash,
  })
}

/**
 * Ensure the requested Playwright browser is installed and able to launch in
 * the requested mode, installing the browser binary quietly when missing.
 *
 * Privileged OS dependency installation (`install-deps`) is strictly opt-in
 * (`installDeps: true`) and NEVER invokes `sudo` silently: when running as a
 * non-root POSIX user, it refuses privilege escalation and returns the exact
 * `fixCommand`. Verbose download and apt logs are suppressed on success (only
 * a concise 1-line `summary` is returned), surfacing only the output tail on
 * failure. Spawn errors are caught and returned as structured results.
 *
 * @param options - Browser target, install mode, and opt-in `installDeps` flag.
 * @returns Structured readiness result after any needed setup.
 */
export async function ensureBrowserReady(
  options: EnsureBrowserReadyOptions = {},
): Promise<BrowserReadinessResult> {
  const initial = await checkBrowserReady(options)
  if (initial.ready) return { ...initial, installed: false }

  const browser = initial.browser
  const isHeadless = initial.headless !== false
  const modeLabel = isHeadless ? 'headless' : 'headed'
  const cwd = options.cwd ?? process.cwd()
  let current = initial
  let didInstall = false

  const isMissingDeps = (res: BrowserReadinessResult): boolean =>
    Boolean(res.missingLibs?.length) || Boolean(res.fixCommand?.includes('install-deps'))
  const isMissingBinary = (res: BrowserReadinessResult): boolean =>
    !isMissingDeps(res) &&
    (Boolean(res.fixCommand?.includes('playwright install')) ||
      /Executable doesn't exist/i.test(res.error ?? ''))

  if (isMissingBinary(current)) {
    let cliEnv: ReturnType<typeof resolveCliEnvironment>
    try {
      cliEnv = resolveCliEnvironment(cwd)
    } catch (error) {
      return {
        ...current,
        ready: false,
        installed: false,
        error: String(error),
        summary: `Playwright ${browser} installation failed: could not resolve @playwright/test CLI.`,
      }
    }

    const onlyFfmpegMissing =
      current.fixCommand === 'npx playwright install ffmpeg' ||
      current.fixCommand === 'npx playwright install --force ffmpeg'
    const forceFfmpeg = current.fixCommand === 'npx playwright install --force ffmpeg'
    const useFullChromium =
      options.onlyShell === false ||
      options.launchOptions?.headless === false ||
      options.launchOptions?.channel === 'chromium'
    const browserInstallArgs =
      browser === 'chromium'
        ? useFullChromium
          ? ['chromium']
          : ['--only-shell', 'chromium']
        : [browser]
    const installArgs = onlyFfmpegMissing
      ? forceFfmpeg
        ? ['--force', 'ffmpeg']
        : ['ffmpeg']
      : options.requireFfmpeg
        ? [...browserInstallArgs, 'ffmpeg']
        : browserInstallArgs
    const command = [process.execPath, cliEnv.cliPath, 'install', ...installArgs]

    let cacheIsReadOnly: boolean
    try {
      cacheIsReadOnly = await readOnlyCache(cliEnv.cache)
    } catch (error) {
      return {
        ...current,
        ready: false,
        installed: false,
        error: error instanceof Error ? error.message : String(error),
        summary: `Playwright ${browser} installation failed: could not inspect browser cache ${cliEnv.cache}.`,
      }
    }

    if (cacheIsReadOnly) {
      return {
        ...current,
        ready: false,
        installed: false,
        error: `Browser cache ${cliEnv.cache} is read-only; cannot install Playwright ${browser}. Set PLAYWRIGHT_BROWSERS_PATH to a writable cache or pre-install the browser.`,
        summary: `Playwright ${browser} cannot be installed into read-only cache ${cliEnv.cache}.`,
      }
    }

    const staleFfmpeg = installArgs.includes('ffmpeg')
      ? await clearStaleFfmpegMarkers(cliEnv.cache, resolveCorePkgJsonFromCli(cliEnv.cliPath))
      : { found: false, stillPresent: false }

    const result = await runCommandQuiet(command, cliEnv.dir, cliEnv.env)
    if (!result.ok) {
      return {
        ...current,
        ready: false,
        installed: false,
        error: formatCommandOutputTail(result.output, result.exitDiagnostic),
        summary: `Playwright ${browser} installation failed (${result.exitDiagnostic}).`,
      }
    }

    if (staleFfmpeg.stillPresent && !installArgs.includes('--force')) {
      const forcedFfmpeg = await runCommandQuiet(
        [process.execPath, cliEnv.cliPath, 'install', '--force', 'ffmpeg'],
        cliEnv.dir,
        cliEnv.env,
      )
      if (!forcedFfmpeg.ok) {
        return {
          ...current,
          ready: false,
          installed: false,
          error: formatCommandOutputTail(forcedFfmpeg.output, forcedFfmpeg.exitDiagnostic),
          summary: `Playwright ffmpeg installation failed (${forcedFfmpeg.exitDiagnostic}).`,
        }
      }
    }

    didInstall = true
    current = await checkBrowserReady(options)
    if (
      !current.ready &&
      !onlyFfmpegMissing &&
      current.fixCommand === 'npx playwright install --force ffmpeg'
    ) {
      const forcedFfmpeg = await runCommandQuiet(
        [process.execPath, cliEnv.cliPath, 'install', '--force', 'ffmpeg'],
        cliEnv.dir,
        cliEnv.env,
      )
      if (!forcedFfmpeg.ok) {
        return {
          ...current,
          ready: false,
          installed: false,
          error: formatCommandOutputTail(forcedFfmpeg.output, forcedFfmpeg.exitDiagnostic),
          summary: `Playwright ffmpeg installation failed (${forcedFfmpeg.exitDiagnostic}).`,
        }
      }
      current = await checkBrowserReady(options)
    }
    if (current.ready) {
      return {
        ...current,
        installed: true,
        summary: `Playwright ${browser} installed and verified ready (${modeLabel}).`,
      }
    }
  }

  if (isMissingDeps(current)) {
    if (options.installDeps !== true) {
      return { ...current, installed: didInstall }
    }

    const isNonRootPosix =
      process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0
    if (isNonRootPosix) {
      const fix = current.fixCommand ?? installDepsFixCommand(browser)
      const libsText = current.missingLibs?.length
        ? current.missingLibs.join(', ')
        : 'system dependencies'
      return {
        ...current,
        ready: false,
        installed: didInstall,
        fixCommand: fix,
        error: `Refusing to run sudo automatically to install missing host libraries (${libsText}). Run manually: ${fix}`,
        summary: `Playwright ${browser} requires root privileges to install host dependencies.`,
      }
    }

    let cliEnv: ReturnType<typeof resolveCliEnvironment>
    try {
      cliEnv = resolveCliEnvironment(cwd)
    } catch (error) {
      return {
        ...current,
        ready: false,
        installed: didInstall,
        error: String(error),
        summary: `Playwright ${browser} dependency installation failed: could not resolve @playwright/test CLI.`,
      }
    }

    const command = [process.execPath, cliEnv.cliPath, 'install-deps', browser]
    const result = await runCommandQuiet(command, cliEnv.dir, cliEnv.env)
    if (!result.ok) {
      return {
        ...current,
        ready: false,
        installed: didInstall,
        error: formatCommandOutputTail(result.output, result.exitDiagnostic),
        summary: `Playwright ${browser} host dependency installation failed (${result.exitDiagnostic}).`,
      }
    }

    const verified = await checkBrowserReady(options)
    if (verified.ready) {
      return {
        ...verified,
        installed: true,
        summary: `Playwright ${browser} host dependencies installed and browser verified ready (${modeLabel}).`,
      }
    }
    return { ...verified, installed: true }
  }

  return { ...current, installed: didInstall }
}

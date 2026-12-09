/**
 * Prepares Playwright's managed browsers before a local test worker can launch one.
 *
 * @module
 */

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'

const INSTALL_TIMEOUT_MS = 240_000
const RESULT_WAIT_MS = INSTALL_TIMEOUT_MS + 10_000
const LIST_TIMEOUT_MS = 30_000
const INSPECTION_OPTIONS = new Set(['--dry-run', '--list', '--help', '-h'])
const SKIP_FAST_CHECK_OPTIONS = new Set([
  '--force',
  '--with-deps',
  '--deps-only',
  ...INSPECTION_OPTIONS,
])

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
  const targets = installArgs.filter(
    (arg, index) => (endOfOptions >= 0 && index > endOfOptions) || !arg.startsWith('-'),
  )
  if (targets.length === 0) return false

  let browsersJsonPath: string
  try {
    const fromTest = createRequire(command[1])
    let corePkgJson: string
    try {
      const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'))
      corePkgJson = fromPlaywright.resolve('playwright-core/package.json')
    } catch (_error) {
      // Fallback when playwright-core is hoisted directly alongside @playwright/test.
      corePkgJson = fromTest.resolve('playwright-core/package.json')
    }
    browsersJsonPath = join(dirname(corePkgJson), 'browsers.json')
  } catch (_error) {
    // Non-standard or mocked CLI layout without playwright-core: fall back to the CLI.
    return false
  }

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
    if (!(await installed(join(cache, dirName)))) return false
  }
  return true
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
  for (const location of locations) if (!(await installed(location))) missing.push(location)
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
        const diagnostic =
          !inspectsOnly && (await readOnlyCache(cache))
            ? await checkReadOnlyCache(command, dir, env, cache)
            : await runInstall(command, dir, env)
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

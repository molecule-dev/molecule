/**
 * Options for opening a real Playwright browser through the bond.
 *
 * @module
 */

import type { LaunchOptions } from '@playwright/test'

import type { E2EConnectOptions } from '@molecule/app-e2e'

/** Which Playwright browser to launch. */
export type PlaywrightBrowserName = 'chromium' | 'firefox' | 'webkit'

/** Options for `provider.connect()` beyond the core's. */
export interface PlaywrightConnectOptions extends E2EConnectOptions {
  /** Browser to launch; default `chromium` (also `MOL_E2E_BROWSER`). */
  browser?: PlaywrightBrowserName
  /** Show the browser window; default headless (also `MOL_E2E_HEADED=1`). */
  headed?: boolean
  /** Extra launch options passed through to Playwright. */
  launchOptions?: LaunchOptions
}

/** Options for {@link checkBrowserReady}. */
export interface CheckBrowserReadyOptions {
  /** Browser to probe; default `'chromium'` (also `MOL_E2E_BROWSER`). */
  browser?: PlaywrightBrowserName
  /** Extra launch options passed to Playwright's headless launch probe. */
  launchOptions?: LaunchOptions
  /** Working directory containing the suite or project Playwright installation. */
  cwd?: string
  /**
   * Also verify that Playwright's managed `ffmpeg` binary is installed in the
   * active browser cache (required when video recording is enabled).
   * Defaults to `false`.
   */
  requireFfmpeg?: boolean
  /**
   * Reuse a matching, unexpired, on-disk-verified readiness marker from
   * `process.env.MOL_E2E_BROWSER_READY` (set earlier in the same invocation,
   * such as by CLI `check` or `global-setup`) to avoid duplicate browser launch
   * probes. Defaults to `true`; pass `false` to force a fresh launch probe.
   */
  useSharedReadiness?: boolean
  /**
   * When `true` and the browser is verified ready, record a bounded marker in
   * `process.env.MOL_E2E_BROWSER_READY` so child processes in the same
   * invocation (such as Playwright global-setup or workers) skip duplicate
   * launch probes. Defaults to `false`.
   */
  shareReadiness?: boolean
}

/** Options for {@link ensureBrowserReady}. */
export interface EnsureBrowserReadyOptions extends CheckBrowserReadyOptions {
  /**
   * For Chromium, install only the headless shell (`--only-shell`).
   * Defaults to `true` unless `launchOptions.headless === false` or `launchOptions.channel === 'chromium'`.
   */
  onlyShell?: boolean
  /**
   * Explicit opt-in to run `playwright install-deps <browser>` when Linux host
   * shared libraries are missing. Defaults to `false`. Never runs `sudo`
   * silently: on POSIX systems when non-root (`process.getuid() !== 0`),
   * `ensureBrowserReady` refuses to escalate privileges and returns the exact
   * `fixCommand` instead.
   */
  installDeps?: boolean
}

/** Structured result returned by {@link checkBrowserReady} and {@link ensureBrowserReady}. */
export interface BrowserReadinessResult {
  /** Whether the browser binary exists and launched cleanly in the requested mode. */
  ready: boolean
  /** Browser engine that was checked (`'chromium'`, `'firefox'`, or `'webkit'`). */
  browser: PlaywrightBrowserName
  /** Whether the browser readiness probe ran headless (`true`) or headed (`false`). */
  headless?: boolean
  /** Resolved executable path when available. */
  executablePath?: string
  /** Missing Linux shared libraries parsed from launch errors (e.g. `['libnspr4.so', 'libnss3.so']`). */
  missingLibs?: string[]
  /** Suggested shell command to fix missing browser binaries or host libraries. */
  fixCommand?: string
  /** Concise error diagnostic when `ready` is `false`. */
  error?: string
  /** Concise one-line summary of the readiness check or install step. */
  summary: string
  /** Set by {@link ensureBrowserReady} to indicate whether an installation ran. */
  installed?: boolean
  /** `true` when readiness was reused from `MOL_E2E_BROWSER_READY` without relaunching the browser. */
  reused?: boolean
}

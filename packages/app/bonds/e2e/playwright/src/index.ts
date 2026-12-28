/**
 * E2E bond that opens real Playwright browsers (Chromium, Firefox, or WebKit)
 * with everything Playwright offers: screenshots, traces, videos, and network
 * interception. It is the bond a molecule sandbox uses too: every sandbox
 * image bakes Playwright's Chromium (the headless shell, its system libraries,
 * and fonts), so `npm run test:e2e` runs there exactly as it does on your own
 * machine and in CI, against the app's own dev server on `localhost`, with no
 * IDE tab involved. `@molecule/app-e2e-preview` remains the way to drive the
 * live preview the person is watching.
 *
 * The Molecule suite installs the managed browser it needs on first use,
 * then Playwright's own fixtures launch it. Set `MOL_E2E_SKIP_BROWSER_INSTALL=1`
 * if you provision browsers yourself. On a read-only browser cache (a mount
 * shared into a container), setup checks the required downloads and fails at
 * once if any are missing. Use {@link checkBrowserReady} or
 * {@link ensureBrowserReady} in scripts and preflight checks to verify that
 * Chromium not only exists on disk, but can actually launch headless with all
 * required Linux shared libraries (`libnspr4.so`, `libnss3.so`, etc.).
 *
 * @example
 * ```ts
 * // e2e/bonds.ts (scaffolded)
 * import { resolveE2EProviderName, setProvider } from '@molecule/app-e2e'
 * import { provider as playwright } from '@molecule/app-e2e-playwright'
 * import { provider as preview } from '@molecule/app-e2e-preview'
 *
 * setProvider(resolveE2EProviderName() === 'preview' ? preview : playwright)
 *
 * // Verify headless browser readiness (binary + shared libraries) before running a script
 * import { checkBrowserReady, connectPlaywright, ensureBrowserReady } from '@molecule/app-e2e-playwright'
 *
 * const status = await checkBrowserReady()
 * if (!status.ready) {
 *   // Installs missing browser quietly (1-line summary); never runs sudo/install-deps silently.
 *   const fixed = await ensureBrowserReady({ browser: status.browser })
 *   if (!fixed.ready) throw new Error(`${fixed.summary} ${fixed.fixCommand ?? fixed.error ?? ''}`)
 * }
 *
 * const page = await connectPlaywright({ baseURL: 'http://localhost:3000', viewport: { width: 390, height: 844 } })
 * await page.goto('/')
 * await page.screenshot({ path: 'home-phone.png' })
 * await page.close() // closes the context and the browser too
 * ```
 *
 * @remarks
 * - **Preflight readiness (`checkBrowserReady` / `ensureBrowserReady`):**
 *   `checkBrowserReady({ browser })` verifies the Playwright binary exists and
 *   can actually launch headless (`launch({ headless: true })` followed by
 *   `.close()`), returning `{ ready, browser, executablePath, missingLibs,
 *   fixCommand, error, summary, reused }`. When Linux shared libraries such as
 *   `libnspr4.so` or `libnss3.so` are missing, `missingLibs` lists them,
 *   `fixCommand` names the exact `install-deps` command, and
 *   `formatBrowserReadinessError(result)` formats a bounded 3-line remediation
 *   diagnostic (using `formatBoundedInstallDepsCommand`, without appending raw
 *   browser launch stderr noise or invoking `sudo`).
 * - **Invocation-scoped readiness sharing (`MOL_E2E_BROWSER_READY`):**
 *   Pass `shareReadiness: true` (or propagate `buildBrowserReadinessEnv(result, options)`
 *   to a child process's `MOL_E2E_BROWSER_READY` env var) so CLI `check`,
 *   Playwright `global-setup`, and workers skip duplicate launch probes within
 *   the same invocation when the browser, mode, cache, runtime, launch options
 *   digest, TTL, and on-disk binary still match (pass `useSharedReadiness: false`
 *   to force a fresh launch probe).
 * - **Safe, quiet installation (`ensureBrowserReady`):** installs missing
 *   browser binaries quietly (suppressing verbose download logs on success and
 *   returning a 1-line `summary`; surfacing only the error tail on failure).
 *   Privileged host dependency installation (`installDeps: true`) is strictly
 *   opt-in and NEVER invokes `sudo` silently: when non-root on POSIX systems,
 *   it refuses privilege escalation and returns `fixCommand`.
 * - Scripts that call `connectPlaywright()` directly can install their browser
 *   first with `ensureBrowserReady()`, `npx playwright install chromium`, or
 *   `installPlaywrightBrowser`.
 * - Inside a molecule sandbox nothing is installed by hand: the image ships
 *   Chromium where Playwright looks by default (`~/.cache/ms-playwright` of
 *   the sandbox user; `PLAYWRIGHT_BROWSERS_PATH` points there too), pinned to
 *   the same Playwright version the scaffold's `@playwright/test` uses. It is
 *   the headless shell, so `headless: false` has no display to open, and the
 *   `firefox`/`webkit` engines are not baked (Chromium is the sandbox engine).
 *   Chromium runs with Playwright's default `chromiumSandbox: false` (the
 *   container is the sandbox), and `/tmp` there is a 256 MB tmpfs, which is
 *   where its per-launch profile goes.
 * - `MOL_E2E_BROWSER=firefox|webkit` picks the engine; `MOL_E2E_HEADED=1`
 *   shows the window (both are for your own machine).
 * - Budget, measured inside a sandbox at the free tier's cap (1 CPU, 1280 MB,
 *   2026-09-22): the browser launches in 0.5-0.8 s; a spec file of four to
 *   seven tests takes 4-13 s including the runner's startup, 0.1-3 s per test;
 *   Chromium's peak RSS is ~170 MB and the runner's ~190 MB. Run ONE spec file
 *   per command so a run never meets the sandbox's per-command cap.
 *
 * @module
 */

export {
  BROWSER_READY_ENV,
  buildBrowserReadinessEnv,
  checkBrowserReady,
  diagnoseBrowserLaunchError,
  ensureBrowserReady,
  formatBoundedInstallDepsCommand,
  formatBrowserReadinessError,
  installPlaywrightBrowser,
} from './install.js'
export { connectPlaywright, provider } from './provider.js'
export * from './types.js'

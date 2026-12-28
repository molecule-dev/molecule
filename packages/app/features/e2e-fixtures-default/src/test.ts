/**
 * Playwright's `test`, with the `page` fixture supplied by the bonded e2e
 * provider when this environment should not launch a browser, and the
 * console-error guard attached when a test uses the page.
 *
 * @module
 */

import { constants } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import {
  type Page,
  type PlaywrightTestArgs,
  type PlaywrightTestOptions,
  type PlaywrightWorkerArgs,
  type PlaywrightWorkerOptions,
  test as base,
  type TestType,
} from '@playwright/test'

import {
  type E2EProvider,
  hasProvider,
  requireProvider,
  resolveE2EProviderName,
  setProvider,
} from '@molecule/app-e2e'

import { type ConsoleGuardFixtures, withConsoleGuard } from './console-guard.js'

/** The provider name this process resolved at import time (see `resolveE2EProviderName`). */
export const e2eProviderName = resolveE2EProviderName()

/**
 * A spec that imports neither `./bonds.js` nor `_helpers.ts` still needs a
 * provider: bond the package named after the resolved provider
 * (`@molecule/app-e2e-<name>`) when it is installed — the scaffolded
 * `e2e/bonds.ts` remains the explicit, overridable wiring.
 */
const bondByName = async (name: string): Promise<void> => {
  if (hasProvider()) return
  const specifier = `@molecule/app-e2e-${name}`
  try {
    const mod = (await import(specifier)) as { provider?: E2EProvider }
    if (mod.provider) setProvider(mod.provider)
  } catch (_error) {
    // The bond package is not installed: requireProvider() below explains what to do.
  }
}

/** Whether Playwright video recording is enabled by the project's `use.video` setting. */
function isVideoRecordingEnabled(video: unknown): boolean {
  if (!video || video === 'off') return false
  if (typeof video === 'string') return true
  if (typeof video === 'object' && 'mode' in video) {
    const mode = (video as { mode?: unknown }).mode
    return typeof mode === 'string' && mode !== 'off'
  }
  return false
}

/** The installer arguments for the local browser Playwright will launch, if it manages it. */
function browserInstallArgs({
  browserName,
  headless,
  channel,
  launchOptions,
  connectOptions,
  video,
}: Pick<
  PlaywrightWorkerOptions,
  'browserName' | 'headless' | 'channel' | 'launchOptions' | 'connectOptions'
> & { video?: unknown }): string[] | undefined {
  const launchChannel = channel ?? launchOptions.channel
  const needFfmpeg = isVideoRecordingEnabled(video)
  if (
    process.env.MOL_E2E_SKIP_BROWSER_INSTALL === '1' ||
    connectOptions ||
    process.env.PW_TEST_CONNECT_WS_ENDPOINT ||
    process.env.SELENIUM_REMOTE_URL
  )
    return
  if (launchOptions.executablePath || (launchChannel && launchChannel !== 'chromium')) {
    return needFfmpeg ? ['ffmpeg'] : undefined
  }
  const withFfmpeg = (baseArgs: string[]): string[] =>
    needFfmpeg ? [...baseArgs, 'ffmpeg'] : baseArgs
  if (browserName === 'firefox' || browserName === 'webkit') return withFfmpeg([browserName])
  if (browserName !== 'chromium') return
  const debug =
    process.env.PWDEBUG ?? process.env.npm_config_pwdebug ?? process.env.npm_package_config_pwdebug
  const inspector = debug && !['0', 'false', 'console'].includes(debug)
  const headed = !(headless ?? launchOptions.headless ?? true) || inspector
  return withFfmpeg([
    headed || launchChannel === 'chromium' ? '--no-shell' : '--only-shell',
    'chromium',
  ])
}

/** Whether a browser binary is already present on disk or `configDir` provides its own Playwright runtime. */
async function shouldPreflightBrowser(
  browserName: string,
  configDir: string,
  execPath: string | undefined,
  effectiveHeadless: boolean,
): Promise<boolean> {
  if (execPath) {
    try {
      await access(execPath, constants.F_OK)
      return true
    } catch (_error) {
      // Check sibling headless-shell install under the same browser cache for headless Chromium.
      if (browserName === 'chromium' && effectiveHeadless) {
        const cacheRoot = dirname(dirname(dirname(execPath)))
        try {
          const entries = await readdir(cacheRoot)
          for (const entry of entries) {
            if (!entry.startsWith('chromium_headless_shell-')) continue
            const subEntries = await readdir(join(cacheRoot, entry)).catch((_subError) => {
              // Unreadable or removed cache subdirectory: treat as no binary present.
              return [] as string[]
            })
            if (subEntries.some((sub) => sub.startsWith('chrome-'))) return true
          }
        } catch (_cacheError) {
          // Cache directory does not exist yet.
        }
      }
    }
  }
  try {
    const localCore = createRequire(import.meta.url).resolve('playwright-core')
    const dirReq = createRequire(join(configDir, 'package.json'))
    let projectCore: string | undefined
    try {
      const cli = dirReq.resolve('@playwright/test/cli')
      const fromCli = createRequire(cli)
      try {
        const fromPw = createRequire(fromCli.resolve('playwright/package.json'))
        projectCore = createRequire(fromPw.resolve('playwright-core/package.json')).resolve('.')
      } catch (_error) {
        projectCore = createRequire(fromCli.resolve('playwright-core/package.json')).resolve('.')
      }
    } catch (_error) {
      projectCore = dirReq.resolve('playwright-core')
    }
    if (projectCore && projectCore !== localCore) return true
  } catch (_error) {
    // No separate project-local playwright-core runtime.
  }
  return false
}

/** Playwright's native browser with a lazy preparatory fixture, or a page from the bonded provider. */
const providerAware: TestType<
  PlaywrightTestArgs & PlaywrightTestOptions,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> =
  e2eProviderName === 'playwright'
    ? base.extend<object, { browserReady: void }>({
        browserReady: [
          async (
            { playwright, browserName, headless, channel, launchOptions, connectOptions, video },
            use,
            workerInfo,
          ) => {
            const requireFfmpeg = isVideoRecordingEnabled(video)
            const args = browserInstallArgs({
              browserName,
              headless,
              channel,
              launchOptions,
              connectOptions,
              video,
            })
            interface PlaywrightReadinessSummary {
              ready: boolean
              browser: 'chromium' | 'firefox' | 'webkit'
              missingLibs?: string[]
              fixCommand?: string
              summary: string
              error?: string
            }
            interface PlaywrightBondModule {
              installPlaywrightBrowser: (args: readonly string[], cwd?: string) => Promise<void>
              checkBrowserReady?: (options?: {
                browser?: 'chromium' | 'firefox' | 'webkit'
                cwd?: string
                requireFfmpeg?: boolean
                launchOptions?: PlaywrightWorkerOptions['launchOptions']
              }) => Promise<PlaywrightReadinessSummary>
              diagnoseBrowserLaunchError?: (
                browser: 'chromium' | 'firefox' | 'webkit',
                error: unknown,
                options?: { executablePath?: string; headless?: boolean },
              ) => PlaywrightReadinessSummary
              formatBrowserReadinessError?: (result: PlaywrightReadinessSummary) => string
            }
            const isRemote = Boolean(
              connectOptions ||
              process.env.PW_TEST_CONNECT_WS_ENDPOINT ||
              process.env.SELENIUM_REMOTE_URL,
            )
            const isManagedEngine =
              browserName === 'chromium' || browserName === 'firefox' || browserName === 'webkit'
            const browserType = !isRemote && isManagedEngine ? playwright[browserName] : undefined
            let pwBond: PlaywrightBondModule | undefined
            if (args) {
              pwBond = await import('@molecule/app-e2e-playwright')
              const config = workerInfo.config.configFile
              const configDir = config ? dirname(config) : process.cwd()
              let alreadyReady = false
              let installArgs = args
              if (
                isManagedEngine &&
                typeof pwBond.checkBrowserReady === 'function' &&
                typeof pwBond.formatBrowserReadinessError === 'function'
              ) {
                const debug =
                  process.env.PWDEBUG ??
                  process.env.npm_config_pwdebug ??
                  process.env.npm_package_config_pwdebug
                const inspector = Boolean(debug && !['0', 'false', 'console'].includes(debug))
                const effectiveHeadless = (headless ?? launchOptions.headless ?? true) && !inspector
                const launchChannel = channel ?? launchOptions.channel
                let execPath = launchOptions.executablePath
                if (!execPath && typeof browserType?.executablePath === 'function') {
                  try {
                    execPath = browserType.executablePath()
                  } catch (_execError) {
                    execPath = undefined
                  }
                }
                if (
                  await shouldPreflightBrowser(browserName, configDir, execPath, effectiveHeadless)
                ) {
                  const preflight = await pwBond.checkBrowserReady({
                    browser: browserName,
                    cwd: configDir,
                    requireFfmpeg,
                    launchOptions: {
                      ...launchOptions,
                      headless: effectiveHeadless,
                      ...(launchChannel ? { channel: launchChannel } : {}),
                    },
                  })
                  if (preflight.ready) {
                    alreadyReady = true
                  } else if (
                    preflight.missingLibs?.length ||
                    preflight.fixCommand?.includes('install-deps')
                  ) {
                    const setupError = new Error(pwBond.formatBrowserReadinessError(preflight))
                    Object.assign(setupError, { readiness: preflight })
                    throw setupError
                  } else if (preflight.fixCommand === 'npx playwright install --force ffmpeg') {
                    installArgs = ['--force', 'ffmpeg']
                  } else if (preflight.fixCommand === 'npx playwright install ffmpeg') {
                    installArgs = ['ffmpeg']
                  }
                }
              }
              if (!alreadyReady) {
                await pwBond.installPlaywrightBrowser(installArgs, configDir)
              }
            }
            const originalLaunch = browserType?.launch
            let restored = false
            if (browserType && typeof originalLaunch === 'function') {
              const wrappedLaunch: typeof originalLaunch = async (opts) => {
                try {
                  return await originalLaunch.call(browserType, opts)
                } catch (error) {
                  const bond =
                    pwBond ??
                    (await import('@molecule/app-e2e-playwright').catch(
                      (_importError) => undefined,
                    ))
                  if (
                    bond &&
                    typeof bond.diagnoseBrowserLaunchError === 'function' &&
                    typeof bond.formatBrowserReadinessError === 'function'
                  ) {
                    let execPath = opts?.executablePath ?? launchOptions.executablePath
                    if (!execPath && typeof browserType.executablePath === 'function') {
                      try {
                        execPath = browserType.executablePath()
                      } catch (_execError) {
                        execPath = undefined
                      }
                    }
                    const effectiveHeadless =
                      (opts?.headless ?? headless ?? launchOptions.headless) !== false
                    const readiness = bond.diagnoseBrowserLaunchError(browserName, error, {
                      executablePath: execPath,
                      headless: effectiveHeadless,
                    })
                    if (readiness.missingLibs?.length || readiness.fixCommand) {
                      const setupError = new Error(bond.formatBrowserReadinessError(readiness), {
                        cause: error,
                      })
                      Object.assign(setupError, { readiness })
                      throw setupError
                    }
                  }
                  throw error
                }
              }
              try {
                browserType.launch = wrappedLaunch
              } catch (_assignError) {
                // Non-writable browserType.launch: leave Playwright's default launch intact.
                restored = true
              }
            }
            try {
              await use()
            } finally {
              if (browserType && typeof originalLaunch === 'function' && !restored) {
                browserType.launch = originalLaunch
              }
            }
          },
          { scope: 'worker', title: 'Molecule browser setup', timeout: 270_000 },
        ],
        // Playwright resolves sibling dependencies in order. The inherited browser launches
        // before this function runs, so browserReady must be the first dependency.
        browser: async ({ browserReady: _browserReady, browser }, use) => use(browser),
      })
    : base.extend<{ page: Page }>({
        page: async ({ baseURL, viewport, actionTimeout, navigationTimeout }, use, testInfo) => {
          await bondByName(e2eProviderName)
          const provider = requireProvider()
          const page = await provider.connect({
            baseURL: baseURL ?? undefined,
            viewport: viewport ?? null,
            timeout: actionTimeout || 10_000,
            navigationTimeout: navigationTimeout || 15_000,
            ...(testInfo.project.use.testIdAttribute
              ? { testIdAttribute: testInfo.project.use.testIdAttribute }
              : {}),
          })
          try {
            await use(page)
          } finally {
            await page.close().catch((_error) => {
              // The page (or its tab) is already gone; nothing left to release.
            })
          }
        },
      })

/**
 * rrweb DOM-mutation recording — captures the page's DOM as a compact
 * event stream (a few KB of JSON) alongside the video recording. The
 * replay viewer's "DOM replay" toggle replays these events through the
 * rrweb player, enabling programmatic DOM inspection that video cannot
 * provide.
 *
 * Only injected when the `playwright` provider is active (a real browser
 * is driving the page); the preview provider does not support
 * `addInitScript` and rrweb is a bonus, not a requirement.
 *
 * Events are extracted in `afterEach` and saved as `rrweb-events.json`
 * in the test's output dir, next to the video.
 */
/**
 * rrweb DOM-mutation recording — OPT-IN via `MOL_E2E_RRWEB=1`.
 *
 * Captures the page's DOM as an event stream saved next to the video for the
 * replay viewer's DOM-replay toggle. Off by default because it (a) loads
 * rrweb from unpkg — unreachable in sandboxed egress and blocked by the CSP
 * that billing/pricing pages ship (each blocked load logs a console.error
 * that fails console-guarded tests fleet-wide), and (b) ran its loader in the
 * init phase where `document.head` can be null. Videos record either way.
 */
const RRWEB_INIT = `
  window.__rrwebEvents = [];
  (function() {
    var meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
    if (!document.head || (meta && meta.content.indexOf('script-src') !== -1 && meta.content.indexOf('unpkg.com') === -1)) return;
    var s = document.createElement('script');
    s.src = 'https://unpkg.com/rrweb@2.0.0-alpha.4/dist/rrweb-all.js';
    s.onload = function() {
      rrweb.record({ emit: function(e) { window.__rrwebEvents.push(e); } });
    };
    document.head.appendChild(s);
  })();
`

const withRrwebRecording: TestType<
  PlaywrightTestArgs & PlaywrightTestOptions,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> =
  e2eProviderName === 'playwright'
    ? providerAware.extend<{ page: Page }>({
        page: async ({ page }, use, testInfo) => {
          if (process.env.MOL_E2E_RRWEB === '1') await page.addInitScript(RRWEB_INIT)
          await use(page)
          try {
            const events: unknown = await page.evaluate(() =>
              '__rrwebEvents' in window ? window.__rrwebEvents : undefined,
            )
            if (Array.isArray(events) && events.length > 0) {
              const fs = await import('node:fs')
              const { join } = await import('node:path')
              const filePath = join(testInfo.outputDir, 'rrweb-events.json')
              fs.writeFileSync(filePath, JSON.stringify(events))
              // Push as a Playwright attachment so the replay reporter
              // can copy it to the chapter dir alongside the video.
              testInfo.attachments.push({
                name: 'rrweb-events',
                path: filePath,
                contentType: 'application/json',
              })
            }
          } catch (_error) {
            // rrweb events are a bonus — never fail the test for them (intentional noop).
          }
        },
      })
    : providerAware

/**
 * Drop-in for `import { test } from '@playwright/test'`.
 *
 * With the `playwright` provider, Playwright's browser fixture supplies real browsers,
 * traces and videos after any needed browser setup. With any other provider (the live
 * preview inside a molecule sandbox) the `page` fixture comes from the bonded
 * provider's `connect()`, honouring the project's `baseURL`, `viewport`,
 * `actionTimeout` and `navigationTimeout` options, and no browser is launched.
 * Either way the console-error guard is attached when the test uses the page fixture.
 */
export const test: TestType<
  PlaywrightTestArgs & PlaywrightTestOptions & ConsoleGuardFixtures,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> = withConsoleGuard(withRrwebRecording)

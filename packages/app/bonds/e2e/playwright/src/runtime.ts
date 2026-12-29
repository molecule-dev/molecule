/**
 * Lazy browser-launcher resolution via `playwright-core` so importing this bond
 * never evaluates `@playwright/test`'s test-runner singleton guard.
 *
 * @module
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'

import type { BrowserType } from '@playwright/test'

import type { PlaywrightBrowserName } from './types.js'

const LOCAL_REQUIRE = createRequire(import.meta.url)

/**
 * Resolves `playwright-core`'s entry path starting from `req` without ever
 * evaluating `@playwright/test` (uses `require.resolve` only).
 *
 * @param req - Module resolver anchored at a project or package directory.
 * @returns Resolved `playwright-core` entry path, or `undefined` if not found.
 */
function resolvePlaywrightCorePath(req: NodeRequire): string | undefined {
  try {
    const testPkgJson = req.resolve('@playwright/test/package.json')
    const fromTest = createRequire(testPkgJson)
    try {
      const playwrightPkgJson = fromTest.resolve('playwright/package.json')
      return createRequire(playwrightPkgJson).resolve('playwright-core')
    } catch (_error) {
      return fromTest.resolve('playwright-core')
    }
  } catch (_error) {
    // Fall through to direct playwright / playwright-core resolution.
  }

  try {
    const playwrightPkgJson = req.resolve('playwright/package.json')
    return createRequire(playwrightPkgJson).resolve('playwright-core')
  } catch (_error) {
    // Fall through to direct playwright-core resolution.
  }

  try {
    return req.resolve('playwright-core')
  } catch (_error) {
    return undefined
  }
}

/**
 * Lazily loads a Playwright {@link BrowserType} from `playwright-core` without
 * importing `@playwright/test` at runtime, preventing Playwright's
 * `"Requiring @playwright/test second time"` crash in monorepo/symlink setups.
 *
 * @param browser - Browser engine name (`'chromium'`, `'firefox'`, or `'webkit'`).
 * @param cwd - Optional project directory to resolve `playwright-core` from first.
 * @returns The matching Playwright {@link BrowserType}.
 */
export function loadLocalBrowserType(browser: PlaywrightBrowserName, cwd?: string): BrowserType {
  const cwdPath = cwd
    ? resolvePlaywrightCorePath(createRequire(join(cwd, 'package.json')))
    : undefined
  const runtimePath = cwdPath ?? resolvePlaywrightCorePath(LOCAL_REQUIRE)
  if (!runtimePath) {
    throw new Error(
      `Cannot resolve playwright-core to launch "${browser}". Install @playwright/test or playwright-core in the project.`,
    )
  }
  const mod = createRequire(runtimePath)(runtimePath) as Record<string, unknown> | null
  const candidate =
    mod && typeof mod === 'object' && Object.hasOwn(mod, browser)
      ? (mod[browser] as Partial<BrowserType> | undefined)
      : undefined
  if (!candidate || typeof candidate.launch !== 'function') {
    throw new Error(`Resolved playwright-core at ${runtimePath} does not export "${browser}".`)
  }
  return candidate as BrowserType
}

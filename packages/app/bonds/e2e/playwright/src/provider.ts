/**
 * The bond: launches a real browser and returns its `Page`. Closing that page
 * also closes the context and the browser opened for it.
 *
 * @module
 */

import process from 'node:process'

import type { Page } from '@playwright/test'

import type { E2EProvider } from '@molecule/app-e2e'

import { loadLocalBrowserType } from './runtime.js'
import type { PlaywrightBrowserName, PlaywrightConnectOptions } from './types.js'

const VALID_BROWSERS = new Set<string>(['chromium', 'firefox', 'webkit'])

const browserName = (options: PlaywrightConnectOptions): PlaywrightBrowserName => {
  const name =
    options.browser ??
    (process.env['MOL_E2E_BROWSER'] as PlaywrightBrowserName | undefined) ??
    'chromium'
  if (typeof name !== 'string' || !VALID_BROWSERS.has(name))
    throw new Error(`unknown browser "${String(name)}": use chromium, firefox or webkit`)
  return name as PlaywrightBrowserName
}

/** The bond: `setProvider(provider)` in your `e2e/bonds.ts`. */
export const provider: E2EProvider = {
  name: 'playwright',
  async connect(options: PlaywrightConnectOptions = {}): Promise<Page> {
    const headless = !(options.headed ?? process.env['MOL_E2E_HEADED'] === '1')
    const name = browserName(options)
    let browser
    try {
      browser = await loadLocalBrowserType(name, process.cwd()).launch({
        headless,
        ...options.launchOptions,
      })
    } catch (error) {
      const message = String((error as Error).message ?? error)
      if (/Executable doesn't exist|browserType\.launch/.test(message)) {
        throw new Error(
          `${message}\n\nInstall the browsers once with: npx playwright install ${name}\n` +
            '(a molecule sandbox ships Chromium under PLAYWRIGHT_BROWSERS_PATH; if it is missing there, the sandbox image predates it; ' +
            'MOL_E2E_PROVIDER=preview drives the live IDE preview instead).',
          { cause: error },
        )
      }
      throw error
    }
    const context = await browser.newContext({
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.viewport === undefined ? {} : { viewport: options.viewport }),
    })
    if (options.timeout) context.setDefaultTimeout(options.timeout)
    if (options.navigationTimeout) context.setDefaultNavigationTimeout(options.navigationTimeout)
    const page = await context.newPage()
    const closePage = page.close.bind(page)
    page.close = async (closeOptions?: Parameters<Page['close']>[0]) => {
      // Teardown is best-effort at each layer: a layer that fails to close
      // (already closed, browser crashed) must not stop the remaining layers.
      await closePage(closeOptions).catch((_error) => undefined)
      await context.close().catch((_error) => undefined)
      await browser.close().catch((_error) => undefined)
    }
    return page
  },
}

/** Open a real browser page from any script. */
export const connectPlaywright = (options: PlaywrightConnectOptions = {}): Promise<Page> =>
  provider.connect(options)

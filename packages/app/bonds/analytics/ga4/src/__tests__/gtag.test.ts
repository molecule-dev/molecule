/**
 * Tests for loading gtag.js into a page: `window.dataLayer`, `window.gtag`, the loader script,
 * and the page context the provider sets before gtag.js reads the page itself.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GA4_DEFAULT_SCRIPT_URL } from '../constants.js'
import { buildScriptUrl } from '../gtag.js'
import type { createProvider as CreateProvider } from '../provider.js'
import { FakeScript, installFakePage } from './fake-page.js'

const ID = 'G-LOADER1234'

let createProvider: typeof CreateProvider

beforeEach(async () => {
  vi.resetAllMocks()
  vi.resetModules()
  ;({ createProvider } = await import('../provider.js'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('buildScriptUrl', () => {
  it('appends the measurement ID as a query parameter', () => {
    expect(buildScriptUrl(GA4_DEFAULT_SCRIPT_URL, ID)).toBe(
      'https://www.googletagmanager.com/gtag/js?id=G-LOADER1234',
    )
  })

  it('joins with & when the base URL already has a query', () => {
    expect(buildScriptUrl('/metrics/gtag.js?v=2', ID)).toBe('/metrics/gtag.js?v=2&id=G-LOADER1234')
  })
})

describe('gtag.js installation', () => {
  it('installs nothing until the first call, then dataLayer, window.gtag and one async script', async () => {
    const page = installFakePage({ href: 'https://app.example.test/home', title: 'Home' })
    const p = createProvider({ measurementId: ID, nonce: 'csp-nonce' })
    expect(page.window.dataLayer).toBeUndefined()
    expect(page.scripts).toHaveLength(0)

    await p.track({ name: 'opened' })

    expect(typeof page.window.gtag).toBe('function')
    expect(page.scripts).toHaveLength(1)
    expect(page.scripts[0]).toMatchObject({
      async: true,
      src: `${GA4_DEFAULT_SCRIPT_URL}?id=${ID}`,
      nonce: 'csp-nonce',
    })
    expect(page.commands().map((command) => command[0])).toEqual(['js', 'set', 'config', 'event'])
    expect(page.commands()[0][1]).toBeInstanceOf(Date)
  })

  it('pushes real Arguments objects, the only data layer entries gtag.js processes', async () => {
    const page = installFakePage()
    await createProvider({ measurementId: ID }).track({ name: 'x' })

    expect(page.entries().length).toBeGreaterThan(0)
    for (const entry of page.entries()) {
      expect(Object.prototype.toString.call(entry)).toBe('[object Arguments]')
    }
  })

  it('honors a scriptUrl override (first-party or server-side tagging loader)', async () => {
    const page = installFakePage()
    await createProvider({
      measurementId: ID,
      scriptUrl: 'https://tags.example.test/gtag/js',
    }).track({
      name: 'x',
    })
    expect(page.scripts.map((script) => script.src)).toEqual([
      'https://tags.example.test/gtag/js?id=G-LOADER1234',
    ])
  })

  it('adds the script once per URL: again for another measurement ID, never for the same one', async () => {
    const page = installFakePage()
    await createProvider({ measurementId: ID }).track({ name: 'a' })
    await createProvider({ measurementId: ID }).track({ name: 'b' })
    await createProvider({ measurementId: 'G-SECOND5678' }).track({ name: 'c' })
    expect(page.scripts.map((script) => script.src)).toEqual([
      `${GA4_DEFAULT_SCRIPT_URL}?id=${ID}`,
      `${GA4_DEFAULT_SCRIPT_URL}?id=G-SECOND5678`,
    ])
  })

  it('does not duplicate a loader script the page already has', async () => {
    const snippet = new FakeScript()
    snippet.src = `${GA4_DEFAULT_SCRIPT_URL}?id=${ID}`
    const page = installFakePage({ scripts: [snippet] })
    await createProvider({ measurementId: ID }).track({ name: 'x' })
    expect(page.scripts).toEqual([snippet])
  })

  it("reuses the page's own window.gtag and keeps its data layer, without a second js command", async () => {
    const page = installFakePage()
    const earlier = ['earlier entry']
    page.window.dataLayer = earlier
    const snippetGtag = vi.fn()
    page.window.gtag = snippetGtag

    await createProvider({ measurementId: ID }).track({ name: 'x' })

    expect(page.window.dataLayer).toBe(earlier)
    expect(page.window.gtag).toBe(snippetGtag)
    expect(snippetGtag.mock.calls.map((call) => call[0])).toEqual(['set', 'config', 'event'])
  })

  it('warns once, naming the URL, when the loader script fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const page = installFakePage()
    await createProvider({ measurementId: ID }).track({ name: 'x' })

    page.scripts[0].fire('error')
    page.scripts[0].fire('error')

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${GA4_DEFAULT_SCRIPT_URL}?id=${ID}`))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOT delivered'))
  })

  it('with a gtag option adds no script and no data layer, but still scrubs the page context', async () => {
    const page = installFakePage({ href: 'https://app.example.test/cb?token=custom-secret&ok=1' })
    const gtag = vi.fn()
    await createProvider({ measurementId: ID, gtag }).track({ name: 'x' })

    expect(page.scripts).toHaveLength(0)
    expect(page.window.dataLayer).toBeUndefined()
    expect(gtag.mock.calls[0]).toEqual([
      'set',
      {
        page_location: 'https://app.example.test/cb?token=[REDACTED]&ok=1',
        page_referrer: '',
        page_title: 'App',
      },
    ])
    expect(JSON.stringify(gtag.mock.calls)).not.toContain('custom-secret')
  })
})

describe('page context in a browser', () => {
  it('sets the scrubbed URL, referrer and title before config, so the first hit is already clean', async () => {
    const page = installFakePage({
      href: 'https://app.example.test/callback?token=ga4-sdk-secret&view=full#access_token=frag-secret',
      referrer: 'https://ref.example.test/start?session=ga4-referrer-secret&safe=1',
      title: 'Reset password for jane@example.test',
    })
    await createProvider({ measurementId: ID }).track({ name: 'x' })

    const commands = page.commands()
    const setIndex = commands.findIndex((command) => command[0] === 'set')
    const configIndex = commands.findIndex((command) => command[0] === 'config')
    expect(setIndex).toBeGreaterThanOrEqual(0)
    expect(setIndex).toBeLessThan(configIndex)
    expect(commands[setIndex][1]).toEqual({
      page_location:
        'https://app.example.test/callback?token=[REDACTED]&view=full#access_token=[REDACTED]',
      page_referrer: 'https://ref.example.test/start?session=[REDACTED]&safe=1',
      page_title: 'Reset password for [REDACTED]',
    })
  })

  it("resolves auto-tracking's relative page URL against the page", async () => {
    const page = installFakePage({ href: 'https://app.example.test/' })
    const p = createProvider({ measurementId: ID })
    await p.page({ path: '/settings', url: '/settings?code=oauth-secret&tab=2' })

    const pageView = page.commands().find((command) => command[1] === 'page_view')
    expect(pageView?.[2]).toMatchObject({
      page_location: 'https://app.example.test/settings?code=[REDACTED]&tab=2',
      send_to: ID,
    })
  })

  it('follows a URL change before the next event, with the previous page as referrer', async () => {
    const page = installFakePage({
      href: 'https://app.example.test/one',
      referrer: 'https://search.example/',
    })
    const p = createProvider({ measurementId: ID })
    await p.track({ name: 'a' })
    page.navigate('https://app.example.test/two?session=nav-secret')
    page.document.title = 'Two'
    await p.track({ name: 'b' })
    await p.track({ name: 'c' })

    const sets = page.commands().filter((command) => command[0] === 'set')
    expect(sets.map((command) => command[1])).toEqual([
      {
        page_location: 'https://app.example.test/one',
        page_referrer: 'https://search.example/',
        page_title: 'App',
      },
      {
        page_location: 'https://app.example.test/two?session=[REDACTED]',
        page_referrer: 'https://app.example.test/one',
        page_title: 'Two',
      },
    ])
  })
})

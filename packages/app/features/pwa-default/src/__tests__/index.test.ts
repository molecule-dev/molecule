import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

/** Captured registerSW options, so a test can fire the PWA lifecycle callbacks. */
const swCallbacks = vi.hoisted(() => ({}) as Record<string, (...args: unknown[]) => unknown>)
const registerSWMock = vi.hoisted(() => vi.fn())

vi.mock('virtual:pwa-register', () => ({
  registerSW: (options: Record<string, (...args: unknown[]) => unknown> = {}) => {
    registerSWMock()
    Object.assign(swCallbacks, options)
    return () => {}
  },
}))

import {
  createInstallPrompt,
  getInstallPrompt,
  getInstallPromptState,
  promptInstall,
  registerPWA,
  resetInstallPromptForTests,
  subscribeInstallPrompt,
} from '../index.js'

describe('@molecule/app-pwa-default', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', false)
    registerSWMock.mockClear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('exports a registerPWA function', () => {
    expect(typeof registerPWA).toBe('function')
    expect(registerPWA.name).toBe('registerPWA')
  })

  it('re-exports the install-prompt controller and singleton helpers', () => {
    expect(typeof createInstallPrompt).toBe('function')
    expect(typeof getInstallPrompt).toBe('function')
    expect(typeof getInstallPromptState).toBe('function')
    expect(typeof promptInstall).toBe('function')
    expect(typeof subscribeInstallPrompt).toBe('function')
    expect(typeof resetInstallPromptForTests).toBe('function')
  })

  it('is a noop in non-browser environments (no window)', () => {
    expect(() => registerPWA()).not.toThrow()
  })

  // X1 sol-m10: the first visit's claim (clientsClaim) fired controllerchange
  // and reloaded the page under every fresh browser context.
  describe('reload on a worker change', () => {
    const saved = { window: globalThis.window, navigator: globalThis.navigator }
    const setUp = (
      controller: object | null,
      inFrame = false,
    ): { sw: EventTarget & { controller: object | null }; reload: ReturnType<typeof vi.fn> } => {
      const sw = new EventTarget() as EventTarget & { controller: object | null }
      sw.controller = controller
      const reload = vi.fn()
      const win = new EventTarget() as EventTarget & { location: { reload: () => void } }
      win.location = { reload }
      Object.assign(win, { top: inFrame ? new EventTarget() : win })
      Object.defineProperty(globalThis, 'window', {
        value: win,
        configurable: true,
        writable: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        value: { serviceWorker: sw },
        configurable: true,
        writable: true,
      })
      registerPWA()
      return { sw, reload }
    }
    afterEach(() => {
      resetInstallPromptForTests()
      Object.defineProperty(globalThis, 'window', {
        value: saved.window,
        configurable: true,
        writable: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        value: saved.navigator,
        configurable: true,
        writable: true,
      })
    })

    it('does not reload when the first worker claims a page that had none', () => {
      const { sw, reload } = setUp(null)
      sw.dispatchEvent(new Event('controllerchange'))
      expect(reload).not.toHaveBeenCalled()
      // A later change is a real update.
      sw.dispatchEvent(new Event('controllerchange'))
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('runs one registrar and one reload listener when called twice on a page', () => {
      const { sw, reload } = setUp({})
      registerPWA()
      expect(registerSWMock).toHaveBeenCalledTimes(1)
      sw.dispatchEvent(new Event('controllerchange'))
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('leaves a legacy startup call inactive in dev', () => {
      vi.stubEnv('DEV', true)
      setUp(null)
      expect(registerSWMock).not.toHaveBeenCalled()
    })

    it('leaves a production page in an IDE preview iframe unregistered', () => {
      setUp(null, true)
      expect(registerSWMock).not.toHaveBeenCalled()
    })

    it.each(['installing', 'waiting'])(
      'does not recover a first visit from a window error while the worker is %s',
      async (pending) => {
        const { sw, reload } = setUp(null)
        const unregister = vi.fn().mockResolvedValue(true)
        Object.assign(sw, { ready: Promise.resolve({ [pending]: {}, unregister }) })
        window.dispatchEvent(new Event('error'))
        // First claim can arrive while an async error handler waits for ready.
        sw.controller = {}
        sw.dispatchEvent(new Event('controllerchange'))
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(unregister).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
      },
    )

    it.each(['installing', 'waiting'])(
      'recovers an existing controlled page when an update is %s',
      async (pending) => {
        const { sw, reload } = setUp({})
        const unregister = vi.fn().mockResolvedValue(true)
        Object.assign(sw, { ready: Promise.resolve({ [pending]: {}, unregister }) })
        window.dispatchEvent(new Event('error'))
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(unregister).toHaveBeenCalledTimes(1)
        expect(reload).toHaveBeenCalledTimes(1)
      },
    )

    it('does not reload a controlled page for an error without a pending update', async () => {
      const { sw, reload } = setUp({})
      const unregister = vi.fn().mockResolvedValue(true)
      Object.assign(sw, { ready: Promise.resolve({ installing: null, waiting: null, unregister }) })
      window.dispatchEvent(new Event('error'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unregister).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
    })

    it('reloads once when a page already under a worker gets a new one', () => {
      const { sw, reload } = setUp({})
      sw.dispatchEvent(new Event('controllerchange'))
      sw.dispatchEvent(new Event('controllerchange'))
      expect(reload).toHaveBeenCalledTimes(1)
    })
  })

  // The banner test needs a real DOM. A per-file jsdom environment breaks the
  // `virtual:pwa-register` mock (the id only resolves through the mocker in
  // the node runner), so a JSDOM document is installed globally here instead.
  describe('update banner (real DOM via JSDOM)', () => {
    let closeDom: (() => void) | null = null

    beforeEach(() => {
      const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        url: 'https://app.test/',
      })
      globalThis.window = dom.window as unknown as Window & typeof globalThis
      globalThis.document = dom.window.document as unknown as Document
      closeDom = () => dom.window.close()
    })

    afterEach(() => {
      resetInstallPromptForTests()
      closeDom?.()
      closeDom = null
    })

    it('escapes t() values interpolated into the banner markup', () => {
      setProvider(
        createSimpleI18nProvider('en', [
          {
            code: 'en',
            name: 'English',
            direction: 'ltr',
            translations: {
              'pwa.updateAvailable': '<img src=x onerror="alert(1)"> Update available',
              'pwa.update': '"><script>alert(2)</script>',
            },
          },
        ]),
      )

      registerPWA()
      swCallbacks.onNeedRefresh?.()

      const banner = document.getElementById('pwa-update-banner')
      expect(banner).not.toBeNull()
      // Hostile markup in the locale strings renders as TEXT — the banner
      // minted no elements from it.
      expect(banner!.querySelector('img')).toBeNull()
      expect(banner!.querySelector('script')).toBeNull()
      const span = banner!.querySelector('span')
      expect(span!.textContent).toContain('<img src=x onerror="alert(1)"> Update available')
      const button = document.getElementById('pwa-update-btn')
      expect(button!.textContent).toContain('"><script>alert(2)</script>')
    })

    it('marks the banner busy, with no class, and shows the updating label on Update', () => {
      setProvider(
        createSimpleI18nProvider('en', [
          {
            code: 'en',
            name: 'English',
            direction: 'ltr',
            translations: { 'pwa.updating': 'Updating…' },
          },
        ]),
      )
      registerPWA()
      swCallbacks.onNeedRefresh?.()

      const banner = document.getElementById('pwa-update-banner')!
      expect(banner.getAttribute('aria-busy')).toBeNull()
      document.getElementById('pwa-update-btn')!.click()
      expect(banner.getAttribute('aria-busy')).toBe('true')
      expect(banner.className).toBe('')
      expect(document.getElementById('pwa-update-title')!.textContent).toBe('Updating…')
    })

    it('shows a one-line summary of what the update brings, as text', async () => {
      document.head.innerHTML = '<meta name="molecule-build-time" content="2026-10-01T00:00:00Z">'
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          entries: [{ type: 'fix', time: '2026-10-02T00:00:00Z', text: '<b>Faster</b> saves' }],
        }),
      })
      vi.stubGlobal('fetch', fetchMock)
      try {
        registerPWA()
        swCallbacks.onNeedRefresh?.()
        const summary = document.getElementById('pwa-update-summary')!
        // The banner shows at once; the summary fills in when the notes arrive.
        expect(summary.hidden).toBe(true)
        await vi.waitFor(() => expect(summary.hidden).toBe(false))
        expect(summary.textContent).toBe('<b>Faster</b> saves')
        expect(summary.querySelector('b')).toBeNull()
        expect(summary.title).toBe('<b>Faster</b> saves')
        expect(String(fetchMock.mock.calls[0][0])).toMatch(/^\/release-notes\.json\?t=\d+$/)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('inherits the app font instead of hardcoding a system font stack on the update banner', () => {
      registerPWA()
      swCallbacks.onNeedRefresh?.()
      const styleEl = document.getElementById('pwa-update-style')
      expect(styleEl).not.toBeNull()
      expect(styleEl!.textContent).toContain('font-family: var(--font-sans, inherit);')
      expect(styleEl!.textContent).not.toContain('system-ui')
    })

    it('uses theme token fallback for update button text and replaces prior update timer', () => {
      vi.useFakeTimers()
      try {
        registerPWA()
        swCallbacks.onNeedRefresh?.()
        const styleEl = document.getElementById('pwa-update-style')
        expect(styleEl!.textContent).toContain(
          'color: var(--color-foreground-inverse, var(--mol-color-text-inverse, #fff));',
        )
        const updateFirst = vi.fn().mockRejectedValue(new Error('offline'))
        const updateSecond = vi.fn().mockResolvedValue(undefined)
        swCallbacks.onRegisteredSW?.('/sw.js', { update: updateFirst })
        swCallbacks.onRegisteredSW?.('/sw.js', { update: updateSecond })
        vi.advanceTimersByTime(5 * 60 * 1000)
        expect(updateFirst).not.toHaveBeenCalled()
        expect(updateSecond).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })
    it('supports disabling summary, custom fontFamily, and custom render callback', async () => {
      document.head.innerHTML = '<meta name="molecule-build-time" content="2026-10-01T00:00:00Z">'
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          entries: [{ type: 'feat', time: '2026-10-02T00:00:00Z', text: 'New inbox' }],
        }),
      })
      vi.stubGlobal('fetch', fetchMock)
      try {
        registerPWA({ summary: false, fontFamily: 'Inter, sans-serif' })
        swCallbacks.onNeedRefresh?.()
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fetchMock).not.toHaveBeenCalled()
        expect(document.getElementById('pwa-update-summary')!.hidden).toBe(true)
        expect(document.getElementById('pwa-update-style')!.textContent).toContain(
          'font-family: Inter, sans-serif;',
        )
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('invokes custom render callback without mounting the default DOM banner', () => {
      const render = vi.fn()
      registerPWA({ summary: false, render })
      swCallbacks.onNeedRefresh?.()
      expect(document.getElementById('pwa-update-banner')).toBeNull()
      expect(render).toHaveBeenCalledTimes(1)
      expect(typeof render.mock.calls[0][0].update).toBe('function')
      expect(render.mock.calls[0][0].summary).toBeUndefined()
    })
  })

  describe('eager install-prompt capture', () => {
    const saved = { window: globalThis.window, navigator: globalThis.navigator }

    const installWindow = (inFrame = false): EventTarget => {
      const sw = new EventTarget() as EventTarget & { controller: object | null }
      sw.controller = null
      const win = new EventTarget() as EventTarget & { location: { reload: () => void } }
      win.location = { reload: vi.fn() }
      Object.assign(win, { top: inFrame ? new EventTarget() : win })
      Object.defineProperty(globalThis, 'window', {
        value: win,
        configurable: true,
        writable: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        value: { serviceWorker: sw },
        configurable: true,
        writable: true,
      })
      return win
    }

    const createBeforeInstallPromptEvent = (): Event => {
      const event = new Event('beforeinstallprompt', { cancelable: true })
      Object.defineProperties(event, {
        platforms: { value: ['web'], enumerable: true },
        prompt: { value: vi.fn(async () => {}), enumerable: true },
        userChoice: {
          value: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
          enumerable: true,
        },
      })
      return event
    }

    afterEach(() => {
      resetInstallPromptForTests()
      Object.defineProperty(globalThis, 'window', {
        value: saved.window,
        configurable: true,
        writable: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        value: saved.navigator,
        configurable: true,
        writable: true,
      })
    })

    it('eagerly initializes install-prompt listener on registerPWA() in production without calling getInstallPrompt()', () => {
      const win = installWindow()
      registerPWA()

      const event = createBeforeInstallPromptEvent()
      win.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(getInstallPromptState().canInstall).toBe(true)
      expect(registerSWMock).toHaveBeenCalledTimes(1)
    })

    it('eagerly initializes install-prompt listener on registerPWA() in dev while skipping service worker registration', () => {
      vi.stubEnv('DEV', true)
      const win = installWindow()
      registerPWA()

      expect(registerSWMock).not.toHaveBeenCalled()

      const event = createBeforeInstallPromptEvent()
      win.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(getInstallPromptState().canInstall).toBe(true)
    })

    it('does not attach install-prompt listener when registerPWA() runs inside an iframe', () => {
      const win = installWindow(true)
      registerPWA()

      const event = createBeforeInstallPromptEvent()
      win.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(false)
      expect(getInstallPromptState().canInstall).toBe(false)
      expect(registerSWMock).not.toHaveBeenCalled()
    })
  })
})

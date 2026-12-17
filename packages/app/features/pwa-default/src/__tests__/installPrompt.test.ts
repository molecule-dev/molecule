import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type BeforeInstallPromptEvent,
  createInstallPrompt,
  getInstallPrompt,
  getInstallPromptState,
  type InstallPromptState,
  promptInstall,
  resetInstallPromptForTests,
  subscribeInstallPrompt,
} from '../installPrompt.js'

interface MockWindowOptions {
  standaloneMedia?: boolean
  matchMediaThrows?: boolean
  navigatorStandalone?: boolean
}

function createMockWindow(options: MockWindowOptions = {}): Window {
  const target = new EventTarget() as EventTarget & {
    matchMedia?: (query: string) => { matches: boolean }
    navigator?: { standalone?: boolean }
  }

  if (options.matchMediaThrows) {
    target.matchMedia = () => {
      throw new Error('matchMedia unavailable')
    }
  } else if (options.standaloneMedia !== undefined) {
    target.matchMedia = (query: string) => ({
      matches: query === '(display-mode: standalone)' && options.standaloneMedia === true,
    })
  }

  target.navigator = {
    standalone: options.navigatorStandalone,
  }

  return target as unknown as Window
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createInstallPromptEvent(options?: {
  outcome?: 'accepted' | 'dismissed'
  platform?: string
  platforms?: readonly string[]
  promptImpl?: () => Promise<void>
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}): {
  event: BeforeInstallPromptEvent
  promptMock: ReturnType<typeof vi.fn<() => Promise<void>>>
} {
  const promptMock = vi.fn<() => Promise<void>>(options?.promptImpl ?? (async () => {}))
  const event = new Event('beforeinstallprompt', { cancelable: true })
  const userChoice =
    options?.userChoice ??
    Promise.resolve({
      outcome: options?.outcome ?? 'accepted',
      platform: options?.platform ?? 'web',
    })

  Object.defineProperties(event, {
    platforms: { value: options?.platforms ?? ['web'], enumerable: true },
    prompt: { value: promptMock, enumerable: true },
    userChoice: { value: userChoice, enumerable: true },
  })

  return { event: event as BeforeInstallPromptEvent, promptMock }
}

describe('installPrompt controller', () => {
  const savedWindow = globalThis.window
  const savedNavigator = globalThis.navigator

  afterEach(() => {
    resetInstallPromptForTests()
    Object.defineProperty(globalThis, 'window', {
      value: savedWindow,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'navigator', {
      value: savedNavigator,
      configurable: true,
      writable: true,
    })
  })

  describe('SSR safety (no window)', () => {
    it('returns an idle controller when window is undefined', async () => {
      Object.defineProperty(globalThis, 'window', {
        value: undefined,
        configurable: true,
        writable: true,
      })

      const controller = createInstallPrompt()
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })
      expect(controller.getState()).toBe(controller.getState())
      expect(await controller.prompt()).toBe('unavailable')

      const listener = vi.fn()
      const unsubscribe = controller.subscribe(listener)
      expect(() => unsubscribe()).not.toThrow()
      expect(() => controller.destroy()).not.toThrow()
      expect(listener).not.toHaveBeenCalled()
    })

    it('supports singleton helpers safely when window is undefined', async () => {
      Object.defineProperty(globalThis, 'window', {
        value: undefined,
        configurable: true,
        writable: true,
      })

      expect(getInstallPromptState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })
      expect(getInstallPromptState()).toBe(getInstallPromptState())
      expect(await promptInstall()).toBe('unavailable')
      const unsubscribe = subscribeInstallPrompt(vi.fn())
      expect(() => unsubscribe()).not.toThrow()
    })
  })

  describe('standalone detection', () => {
    it('detects installed state via matchMedia (display-mode: standalone)', async () => {
      const target = createMockWindow({ standaloneMedia: true })
      const controller = createInstallPrompt({ target })

      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: true,
        prompting: false,
        outcome: null,
      })

      const listener = vi.fn()
      controller.subscribe(listener)
      const { event } = createInstallPromptEvent()
      target.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(controller.getState().canInstall).toBe(false)
      expect(listener).not.toHaveBeenCalled()
      expect(await controller.prompt()).toBe('unavailable')
      controller.destroy()
    })

    it('detects installed state via navigator.standalone === true', async () => {
      const target = createMockWindow({ standaloneMedia: false, navigatorStandalone: true })
      const controller = createInstallPrompt({ target })

      expect(controller.getState().installed).toBe(true)
      expect(controller.getState().canInstall).toBe(false)
      expect(await controller.prompt()).toBe('unavailable')
      controller.destroy()
    })

    it('handles throwing matchMedia gracefully and falls back to navigator.standalone', () => {
      const target = createMockWindow({ matchMediaThrows: true, navigatorStandalone: true })
      const controller = createInstallPrompt({ target })

      expect(controller.getState().installed).toBe(true)
      controller.destroy()
    })
  })

  describe('beforeinstallprompt and prompt() lifecycle', () => {
    it('returns unavailable when no deferred event has been captured', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const listener = vi.fn()
      controller.subscribe(listener)

      expect(await controller.prompt()).toBe('unavailable')
      expect(listener).not.toHaveBeenCalled()
      controller.destroy()
    })

    it('prevents default on beforeinstallprompt, exposes canInstall, and resolves accepted', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const states: InstallPromptState[] = []
      controller.subscribe((next) => states.push(next))

      const choiceDeferred = createDeferred<{
        outcome: 'accepted' | 'dismissed'
        platform: string
      }>()
      const { event, promptMock } = createInstallPromptEvent({
        userChoice: choiceDeferred.promise,
      })

      target.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(controller.getState()).toEqual({
        canInstall: true,
        installed: false,
        prompting: false,
        outcome: null,
      })

      const promptPromise = controller.prompt()
      // While native prompt is open, prompting is true and concurrent calls are rejected as unavailable.
      expect(controller.getState()).toEqual({
        canInstall: true,
        installed: false,
        prompting: true,
        outcome: null,
      })
      expect(await controller.prompt()).toBe('unavailable')

      choiceDeferred.resolve({ outcome: 'accepted', platform: 'web' })
      expect(await promptPromise).toBe('accepted')
      expect(promptMock).toHaveBeenCalledTimes(1)
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: true,
        prompting: false,
        outcome: 'accepted',
      })

      // Consumed event cannot be prompted again.
      expect(await controller.prompt()).toBe('unavailable')

      expect(states).toEqual([
        { canInstall: true, installed: false, prompting: false, outcome: null },
        { canInstall: true, installed: false, prompting: true, outcome: null },
        { canInstall: false, installed: true, prompting: false, outcome: 'accepted' },
      ])
      controller.destroy()
    })

    it('handles dismissed prompt and allows re-prompting if a fresh beforeinstallprompt fires', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })

      const first = createInstallPromptEvent({ outcome: 'dismissed' })
      target.dispatchEvent(first.event)
      expect(await controller.prompt()).toBe('dismissed')
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: 'dismissed',
      })
      expect(await controller.prompt()).toBe('unavailable')

      const second = createInstallPromptEvent({ outcome: 'accepted' })
      target.dispatchEvent(second.event)
      expect(controller.getState().canInstall).toBe(true)
      expect(await controller.prompt()).toBe('accepted')
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: true,
        prompting: false,
        outcome: 'accepted',
      })
      controller.destroy()
    })

    it('recovers cleanly without getting stuck in prompting: true when event.prompt() throws', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const states: InstallPromptState[] = []
      controller.subscribe((next) => states.push(next))

      const { event } = createInstallPromptEvent({
        promptImpl: async () => {
          throw new Error('User gesture required')
        },
      })
      target.dispatchEvent(event)

      expect(await controller.prompt()).toBe('unavailable')
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })
      expect(states[states.length - 1]).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })
      controller.destroy()
    })

    it('recovers cleanly when event.userChoice rejects', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const rejectedChoice = Promise.reject(new Error('Prompt aborted'))
      // Attach a noop rejection handler so Node does not flag unhandledRejection before prompt() awaits it.
      rejectedChoice.catch((_error) => {})

      const { event } = createInstallPromptEvent({ userChoice: rejectedChoice })
      target.dispatchEvent(event)

      expect(await controller.prompt()).toBe('unavailable')
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })
      controller.destroy()
    })

    it('ignores malformed beforeinstallprompt events lacking prompt() or userChoice', () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const listener = vi.fn()
      controller.subscribe(listener)

      const bogus = new Event('beforeinstallprompt', { cancelable: true })
      target.dispatchEvent(bogus)

      expect(bogus.defaultPrevented).toBe(false)
      expect(controller.getState().canInstall).toBe(false)
      expect(listener).not.toHaveBeenCalled()
      controller.destroy()
    })
  })

  describe('appinstalled event', () => {
    it('clears deferred event, sets installed: true, canInstall: false, prompting: false', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const listener = vi.fn()
      controller.subscribe(listener)

      const { event } = createInstallPromptEvent()
      target.dispatchEvent(event)
      expect(controller.getState().canInstall).toBe(true)

      target.dispatchEvent(new Event('appinstalled'))
      expect(controller.getState()).toEqual({
        canInstall: false,
        installed: true,
        prompting: false,
        outcome: null,
      })
      expect(listener).toHaveBeenCalledTimes(2)
      expect(await controller.prompt()).toBe('unavailable')
      controller.destroy()
    })
  })

  describe('subscribe, unsubscribe, and destroy', () => {
    it('stops notifying unsubscribed listeners while keeping other subscribers active', () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })
      const first = vi.fn()
      const second = vi.fn()

      const unsubFirst = controller.subscribe(first)
      controller.subscribe(second)
      unsubFirst()

      const { event } = createInstallPromptEvent()
      target.dispatchEvent(event)

      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledWith({
        canInstall: true,
        installed: false,
        prompting: false,
        outcome: null,
      })
      controller.destroy()
    })

    it('keeps getState() referentially stable between identical states', () => {
      const target = createMockWindow({ standaloneMedia: false })
      const controller = createInstallPrompt({ target })

      const initial = controller.getState()
      expect(controller.getState()).toBe(initial)

      target.dispatchEvent(createInstallPromptEvent().event)
      const afterEvent = controller.getState()
      expect(afterEvent).not.toBe(initial)
      expect(controller.getState()).toBe(afterEvent)
      controller.destroy()
    })

    it('removes window listeners and clears subscribers on destroy()', async () => {
      const target = createMockWindow({ standaloneMedia: false })
      const removeSpy = vi.spyOn(target, 'removeEventListener')
      const controller = createInstallPrompt({ target })
      const listener = vi.fn()
      controller.subscribe(listener)

      controller.destroy()
      // Calling destroy() twice is a safe noop.
      controller.destroy()

      expect(removeSpy).toHaveBeenCalledWith('beforeinstallprompt', expect.any(Function))
      expect(removeSpy).toHaveBeenCalledWith('appinstalled', expect.any(Function))

      const { event } = createInstallPromptEvent()
      target.dispatchEvent(event)
      target.dispatchEvent(new Event('appinstalled'))

      expect(event.defaultPrevented).toBe(false)
      expect(listener).not.toHaveBeenCalled()
      expect(await controller.prompt()).toBe('unavailable')

      // Subscribing after destroy returns a noop unsubscribe and never registers.
      const postDestroyListener = vi.fn()
      const unsub = controller.subscribe(postDestroyListener)
      expect(() => unsub()).not.toThrow()
      expect(postDestroyListener).not.toHaveBeenCalled()
    })
  })

  describe('singleton helpers', () => {
    it('lazily shares one controller for window and resets via resetInstallPromptForTests()', async () => {
      const win = createMockWindow({ standaloneMedia: false })
      Object.defineProperty(globalThis, 'window', {
        value: win,
        configurable: true,
        writable: true,
      })

      const controller = getInstallPrompt()
      expect(getInstallPrompt()).toBe(controller)
      expect(getInstallPromptState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })

      const listener = vi.fn()
      const unsubscribe = subscribeInstallPrompt(listener)

      const { event } = createInstallPromptEvent({ outcome: 'accepted' })
      win.dispatchEvent(event)

      expect(getInstallPromptState().canInstall).toBe(true)
      expect(listener).toHaveBeenCalledTimes(1)

      expect(await promptInstall()).toBe('accepted')
      expect(getInstallPromptState()).toEqual({
        canInstall: false,
        installed: true,
        prompting: false,
        outcome: 'accepted',
      })

      unsubscribe()
      resetInstallPromptForTests()

      const fresh = getInstallPrompt()
      expect(fresh).not.toBe(controller)
      expect(getInstallPromptState()).toEqual({
        canInstall: false,
        installed: false,
        prompting: false,
        outcome: null,
      })
    })
  })
})

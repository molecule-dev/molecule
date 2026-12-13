// @vitest-environment jsdom
import { createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { createPullToRefresh, startsInScrolledContainer } from '../controller.js'
import PullToRefresh from '../PullToRefresh.svelte'

const i18nProvider = createSimpleI18nProvider('en', [
  { code: 'en', name: 'English', direction: 'ltr', translations: {} },
])
setProvider(i18nProvider)

const mounted: Array<{ instance: ReturnType<typeof mount>; host: HTMLElement }> = []

const dispatchTouch = (
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  ys: number[],
): void => {
  const event = new window.Event(type, { bubbles: true, cancelable: true })
  const touches = ys.map((clientY) => ({ clientY }))
  Object.defineProperty(event, 'touches', { value: touches })
  target.dispatchEvent(event)
}

describe('@molecule/app-pull-to-refresh-svelte', () => {
  beforeEach(() => {
    setClassMap(classMap)
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true })
    Object.defineProperty(document.documentElement, 'scrollTop', {
      value: 0,
      configurable: true,
      writable: true,
    })
  })

  afterEach(async () => {
    while (mounted.length > 0) {
      const entry = mounted.pop()!
      await unmount(entry.instance)
      entry.host.remove()
    }
    vi.useRealTimers()
  })

  it('triggers onRefresh on release after crossing threshold and resets to idle', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const phases: string[] = []
    const ctrl = createPullToRefresh({
      onRefresh,
      threshold: 80,
      slack: 10,
      cooldownMs: 0,
      onStateChange: (s) => phases.push(s.phase),
    })

    dispatchTouch(window, 'touchstart', [100])
    dispatchTouch(window, 'touchmove', [150])
    expect(ctrl.getState()).toMatchObject({ phase: 'pulling', distance: 40 })

    dispatchTouch(window, 'touchmove', [200])
    expect(ctrl.getState()).toMatchObject({ phase: 'ready', distance: 80, progress: 1 })
    expect(onRefresh).not.toHaveBeenCalled()

    dispatchTouch(window, 'touchend', [])
    await new Promise((r) => setTimeout(r, 0))

    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(phases).toContain('refreshing')
    expect(ctrl.getState().phase).toBe('idle')
    ctrl.destroy()
  })

  it('triggers immediately at threshold when triggerMode is "threshold" and honors cooldown', async () => {
    vi.useFakeTimers()
    const onRefresh = vi.fn()
    const ctrl = createPullToRefresh({
      onRefresh,
      threshold: 60,
      slack: 10,
      cooldownMs: 2000,
      triggerMode: 'threshold',
    })

    dispatchTouch(window, 'touchstart', [0])
    dispatchTouch(window, 'touchmove', [80])
    await vi.runAllTicks()
    expect(onRefresh).toHaveBeenCalledTimes(1)

    dispatchTouch(window, 'touchstart', [0])
    dispatchTouch(window, 'touchmove', [80])
    await vi.runAllTicks()
    expect(onRefresh).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(2100)
    dispatchTouch(window, 'touchstart', [0])
    dispatchTouch(window, 'touchmove', [80])
    await vi.runAllTicks()
    expect(onRefresh).toHaveBeenCalledTimes(2)
    ctrl.destroy()
  })

  it('ignores pulls when scrolled down, multi-touch, or starting inside a scrolled/contained ancestor', () => {
    const scroller = document.createElement('div')
    const inner = document.createElement('span')
    scroller.appendChild(inner)
    document.body.appendChild(scroller)

    Object.defineProperty(scroller, 'scrollTop', { value: 24, configurable: true })
    expect(startsInScrolledContainer(inner)).toBe(true)

    Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true })
    scroller.style.overscrollBehaviorY = 'contain'
    expect(startsInScrolledContainer(inner)).toBe(true)
    scroller.remove()

    const onRefresh = vi.fn()
    const ctrl = createPullToRefresh({ onRefresh, threshold: 50, slack: 0 })
    dispatchTouch(window, 'touchstart', [10, 20])
    dispatchTouch(window, 'touchmove', [100, 110])
    dispatchTouch(window, 'touchend', [])
    expect(onRefresh).not.toHaveBeenCalled()

    Object.defineProperty(window, 'scrollY', { value: 40, configurable: true })
    dispatchTouch(window, 'touchstart', [10])
    dispatchTouch(window, 'touchmove', [100])
    dispatchTouch(window, 'touchend', [])
    expect(onRefresh).not.toHaveBeenCalled()
    ctrl.destroy()
  })

  it('renders indicator state via <PullToRefresh> and triggers onRefresh on release', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const children = createRawSnippet(() => ({ render: () => '<div>Inbox</div>' }))
    const instance = mount(PullToRefresh, {
      target: host,
      props: { onRefresh, threshold: 50, slack: 0, cooldownMs: 0, children },
    })
    mounted.push({ instance, host })
    flushSync()

    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(host.querySelector('[data-mol-id="pull-to-refresh"]')?.getAttribute('data-phase')).toBe(
      'idle',
    )

    dispatchTouch(window, 'touchstart', [10])
    dispatchTouch(window, 'touchmove', [40])
    flushSync()
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Pull to refresh')

    dispatchTouch(window, 'touchmove', [70])
    flushSync()
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Release to refresh')

    dispatchTouch(window, 'touchend', [])
    await Promise.resolve()
    flushSync()
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})

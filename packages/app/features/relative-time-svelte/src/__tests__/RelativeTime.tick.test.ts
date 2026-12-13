// @vitest-environment jsdom
/**
 * Component tests of the Svelte `RelativeTime`'s clock — the port of
 * `@molecule/app-relative-time-react/src/__tests__/RelativeTime.tick.test.tsx`
 * (the same test names): "now" is committed state, so the label advances when
 * the refresh interval fires, and an unrelated re-render does not re-read the
 * clock (a `refreshMs={0}` label holds its mount value). Rendered with a real
 * mount (jsdom) against the bonded provider.
 *
 * @module
 */

import { flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import RelativeTime from '../RelativeTime.svelte'
import { reactiveProps } from './reactive-props.svelte.js'

const provider = createSimpleI18nProvider('en', [
  { code: 'en', name: 'English', direction: 'ltr', translations: {} },
])
setProvider(provider)

/** The fake system clock's start. */
const START = new Date('2026-11-18T12:00:00.000Z')

/** Five minutes before {@link START} — the component reads `Date.now()` itself. */
const FIVE_MINUTES_AGO = new Date(START.getTime() - 5 * 60_000).toISOString()

/** The instances mounted during one test, unmounted in `afterEach`. */
const mounted: ReturnType<typeof mount>[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
})

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
  vi.useRealTimers()
  await provider.setLocale('en')
})

/**
 * Mounts the component and returns its host element.
 *
 * @param props - Props over `RelativeTime`.
 * @returns The host element whose content the component rendered.
 */
function mountComponent(props: Record<string, unknown>): HTMLElement {
  const target = document.createElement('div')
  document.body.appendChild(target)
  mounted.push(mount(RelativeTime as never, { target, props }))
  flushSync()
  return target
}

/** The `<time>` element's text. */
const label = (host: HTMLElement): string | null => host.querySelector('time')?.textContent ?? null

describe('<RelativeTime> clock', () => {
  it('advances the label when the refresh interval fires', () => {
    const host = mountComponent({ date: FIVE_MINUTES_AGO, locale: 'en', refreshMs: 60_000 })
    expect(label(host)).toBe('5 minutes ago')
    vi.advanceTimersByTime(60_000)
    flushSync()
    expect(label(host)).toBe('6 minutes ago')
  })

  it('holds its mount value on an unrelated re-render when refreshMs is 0', () => {
    const props = reactiveProps({
      date: FIVE_MINUTES_AGO,
      locale: 'en',
      refreshMs: 0,
      className: 'before',
    })
    const host = mountComponent(props)
    expect(label(host)).toBe('5 minutes ago')
    vi.setSystemTime(new Date(START.getTime() + 2 * 60_000))
    props.className = 'after'
    flushSync()
    // The unrelated prop change reached the DOM; the clock it shows is still
    // the mount value.
    expect(host.querySelector('time')?.getAttribute('class')).toBe('after')
    expect(label(host)).toBe('5 minutes ago')
  })

  it('renders against a fixed now prop without starting an interval timer', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      const host = mountComponent({
        date: FIVE_MINUTES_AGO,
        now: START,
        locale: 'en',
        refreshMs: 1_000,
      })
      expect(label(host)).toBe('5 minutes ago')
      expect(setIntervalSpy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(120_000)
      flushSync()
      expect(label(host)).toBe('5 minutes ago')
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it('updates the label when a fixed now prop changes without starting a timer', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      const props = reactiveProps({
        date: FIVE_MINUTES_AGO,
        now: START as Date | number,
        locale: 'en',
        refreshMs: 1_000,
      })
      const host = mountComponent(props)
      expect(label(host)).toBe('5 minutes ago')
      props.now = new Date(START.getTime() + 2 * 60_000)
      flushSync()
      expect(label(host)).toBe('7 minutes ago')
      expect(setIntervalSpy).not.toHaveBeenCalled()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })
})

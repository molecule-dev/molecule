// @vitest-environment jsdom
/**
 * Component tests of `RelativeTime`'s locale handling: without a `locale`
 * prop the label formats in the app's active i18n locale and follows a
 * locale switch; an explicit `locale` still wins. The ports carry the same
 * test names against their own binding's `useLocale`.
 *
 * @module
 */

import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { RelativeTime } from '../RelativeTime.js'

/** Five minutes before the real clock — the component reads `Date.now()` itself. */
const FIVE_MINUTES_AGO = new Date(Date.now() - 5 * 60_000).toISOString()

const provider = createSimpleI18nProvider('en', [
  { code: 'en', name: 'English', direction: 'ltr', translations: {} },
  { code: 'fr', name: 'Français', direction: 'ltr', translations: {} },
])
setProvider(provider)

const mounted: Array<{ root: Root; host: HTMLElement }> = []

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    await act(async () => entry.root.unmount())
    entry.host.remove()
  }
  await act(async () => {
    await provider.setLocale('en')
  })
})

/**
 * Mounts the component and returns its `<time>` text.
 *
 * @param props - Props over `RelativeTime`.
 * @returns The host element.
 */
async function mount(props: Record<string, unknown>, children?: ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(createElement(RelativeTime, { date: FIVE_MINUTES_AGO, ...props }, children))
  })
  return host
}

describe('RelativeTime locale', () => {
  it('formats in the active app locale when no locale prop is given', async () => {
    const container = await mount({})
    expect(container.querySelector('time')?.textContent).toBe('5 minutes ago')
  })

  it('switching the provider locale changes the formatted label', async () => {
    const container = await mount({})
    expect(container.querySelector('time')?.textContent).toBe('5 minutes ago')
    await act(async () => {
      await provider.setLocale('fr')
    })
    expect(container.querySelector('time')?.textContent).toBe('il y a 5 minutes')
  })

  it('an explicit locale prop still wins over the active app locale', async () => {
    const container = await mount({ locale: 'en-US' })
    expect(container.querySelector('time')?.textContent).toBe('5 minutes ago')
    await act(async () => {
      await provider.setLocale('fr')
    })
    expect(container.querySelector('time')?.textContent).toBe('5 minutes ago')
  })

  it('formats compact style via formatStyle prop and guards invalid dates', async () => {
    const compact = await mount({ formatStyle: 'compact' })
    expect(compact.querySelector('time')?.textContent).toBe('5m ago')
    const invalid = await mount({ date: new Date('invalid'), titleLocale: 'en-US' })
    expect(invalid.querySelector('time')?.textContent).toBe('')
  })

  it('forwards formatOptions (numeric, justNowBelowMs, invalidFallback) to formatRelativeTime', async () => {
    const fixedNow = Date.UTC(2026, 4, 13, 12, 0, 0)
    const numericAlways = await mount({
      date: new Date(fixedNow - 86_400_000).toISOString(),
      now: fixedNow,
      locale: 'en-US',
      formatOptions: { numeric: 'always' },
    })
    expect(numericAlways.querySelector('time')?.textContent).toBe('1 day ago')

    const justNow = await mount({
      date: new Date(fixedNow - 5_000).toISOString(),
      now: fixedNow,
      locale: 'en-US',
      formatOptions: { justNowBelowMs: 60_000 },
    })
    expect(justNow.querySelector('time')?.textContent).toBe('now')

    const fallback = await mount({
      date: 'not-a-date',
      now: fixedNow,
      locale: 'en-US',
      formatOptions: { invalidFallback: '—' },
    })
    expect(fallback.querySelector('time')?.textContent).toBe('—')

    const merged = await mount({
      date: new Date(fixedNow - 5 * 60_000).toISOString(),
      now: fixedNow,
      locale: 'en-US',
      formatStyle: 'compact',
      formatOptions: { numeric: 'always' },
    })
    expect(merged.querySelector('time')?.textContent).toBe('5m ago')
  })

  it('renders children inside the time element', async () => {
    const container = await mount(
      {},
      createElement('span', { 'data-testid': 'suffix' }, ' (edited)'),
    )
    const time = container.querySelector('time')
    expect(time?.querySelector('[data-testid="suffix"]')?.textContent).toBe(' (edited)')
  })

  it('applies className onto the root element', async () => {
    const container = await mount({ className: 'custom-rt' })
    expect(container.querySelector('time')?.getAttribute('class')).toContain('custom-rt')
  })
})

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import type { NotificationWrapperProps } from '../NotificationWrapper.js'

// `getClassMap()` → a Proxy: `cn(...)` joins truthy strings, a call gives `cm-<member>`
// and `bgTone` names the tone it was asked for. The members that are a class and not
// a call are strings, so the markup shows every member the component took from the map.
// A member whose name is also a class (`cm-uppercase`) stays apart from it.
/** The ClassMap members the badge reads as a class, without a call. */
const CLASS_MEMBERS = vi.hoisted(() => new Set(['roundedFull', 'surfaceSecondary']))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = `cm-${String(prop)}`
        if (prop === 'bgTone') return (tone: string) => `${token}-${tone}`
        return CLASS_MEMBERS.has(String(prop)) ? token : () => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { NotificationBadge } = await import('../NotificationBadge.js')
const { NotificationDot } = await import('../NotificationDot.js')
const { NotificationWrapper } = await import('../NotificationWrapper.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/**
 * Render a `NotificationWrapper` element with its decorated child.
 * @param props - Wrapper props other than `children`.
 * @param children - The wrapped child node.
 * @returns The rendered static markup.
 */
const wrapper = (props: Omit<NotificationWrapperProps, 'children'>, children: ReactNode): string =>
  html(createElement(NotificationWrapper, { ...props, children }))

describe('NotificationBadge', () => {
  it('renders children after the count inside the styled badge', () => {
    const markup = html(
      createElement(
        NotificationBadge,
        { count: 3, className: 'custom' },
        createElement('b', null, 'new'),
      ),
    )
    expect(markup).toMatch(/class="[^"]*cm-roundedFull[^"]* custom"/)
    expect(markup).toContain('>3<b>new</b></span>')
  })

  it('renders the count', () => {
    expect(html(createElement(NotificationBadge, { count: 5 }))).toContain('>5<')
  })

  it('renders nothing when count is 0 (hideOnZero default)', () => {
    expect(html(createElement(NotificationBadge, { count: 0 }))).toBe('')
  })

  it('renders nothing for a negative count under the default hideOnZero', () => {
    expect(html(createElement(NotificationBadge, { count: -3 }))).toBe('')
  })

  it('renders a 0 badge when hideOnZero is false', () => {
    expect(html(createElement(NotificationBadge, { count: 0, hideOnZero: false }))).toContain('>0<')
  })

  it('clamps to "99+" by default when count exceeds the max', () => {
    expect(html(createElement(NotificationBadge, { count: 250 }))).toContain('99+')
  })

  it('honours a custom max for the overflow display', () => {
    expect(html(createElement(NotificationBadge, { count: 12, max: 9 }))).toContain('9+')
  })

  it('shows the raw count when it equals the max (no overflow)', () => {
    expect(html(createElement(NotificationBadge, { count: 99 }))).toContain('>99<')
  })

  it('sets aria-label to the true count even when display overflows', () => {
    expect(html(createElement(NotificationBadge, { count: 250 }))).toContain('aria-label="250"')
  })

  it('maps each variant to its background token', () => {
    for (const [variant, bg] of [
      ['error', 'cm-bgTone-error'],
      ['warning', 'cm-bgTone-warning'],
      ['info', 'cm-bgTone-info'],
      ['success', 'cm-bgTone-success'],
      ['neutral', 'cm-surfaceSecondary'],
    ] as const) {
      expect(html(createElement(NotificationBadge, { count: 1, variant }))).toContain(bg)
    }
  })

  it('gives the neutral variant a visible surface', () => {
    const markup = html(createElement(NotificationBadge, { count: 1, variant: 'neutral' }))
    expect(markup).toContain('cm-surfaceSecondary')
    // Sanity: the token rides in a class attribute, so the pill is painted.
    expect(markup).toMatch(new RegExp(`class="[^"]*cm-surfaceSecondary`))
  })

  it('defaults to the error variant', () => {
    expect(html(createElement(NotificationBadge, { count: 1 }))).toContain('cm-bgTone-error')
  })

  it('forwards className', () => {
    expect(html(createElement(NotificationBadge, { count: 1, className: 'badge-cls' }))).toContain(
      'badge-cls',
    )
  })
})

describe('NotificationDot', () => {
  it('renders decorative children inside the styled dot', () => {
    const markup = html(
      createElement(NotificationDot, { className: 'custom' }, createElement('b', null, '!')),
    )
    expect(markup).toMatch(/class="[^"]*cm-roundedFull[^"]* custom"/)
    expect(markup).toContain('><b>!</b></span>')
  })

  it('renders by default (visible defaults to true)', () => {
    expect(html(createElement(NotificationDot, {}))).toContain('<span')
  })

  it('renders nothing when visible is false', () => {
    expect(html(createElement(NotificationDot, { visible: false }))).toBe('')
  })

  it('is aria-hidden (presence indicator, not announced)', () => {
    expect(html(createElement(NotificationDot, {}))).toContain('aria-hidden="true"')
  })

  it('maps each variant to its background token', () => {
    expect(html(createElement(NotificationDot, { variant: 'success' }))).toContain(
      'cm-bgTone-success',
    )
    expect(html(createElement(NotificationDot, { variant: 'neutral' }))).toContain(
      'cm-surfaceSecondary',
    )
  })

  it('gives the neutral dot a visible surface', () => {
    const markup = html(createElement(NotificationDot, { variant: 'neutral' }))
    expect(markup).toContain('cm-surfaceSecondary')
  })

  it('defaults to an 8px inline dot', () => {
    const markup = html(createElement(NotificationDot, {}))
    expect(markup).toContain('width:8px')
    expect(markup).toContain('display:inline-block')
  })

  it('honours a custom size', () => {
    expect(html(createElement(NotificationDot, { size: 14 }))).toContain('width:14px')
  })

  it('absolutely positions at the corner when position="corner"', () => {
    const markup = html(createElement(NotificationDot, { position: 'corner' }))
    expect(markup).toContain('position:absolute')
    expect(markup).toContain('top:2px')
    expect(markup).toContain('right:2px')
  })

  it('forwards className', () => {
    expect(html(createElement(NotificationDot, { className: 'dot-cls' }))).toContain('dot-cls')
  })
})

describe('NotificationWrapper', () => {
  it('places children before the badge inside the styled wrapper', () => {
    const markup = wrapper({ count: 3, className: 'custom' }, createElement('b', null, 'Inbox'))
    expect(markup).toContain('class="cm-position custom"')
    expect(markup).toContain('><b>Inbox</b><span')
    expect(markup).toContain('aria-label="3"')
  })

  it('renders its child', () => {
    const markup = wrapper({ count: 3 }, createElement('button', { 'data-child': '' }, 'inbox'))
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('inbox')
  })

  it('renders the badge alongside the child when count > 0', () => {
    const markup = wrapper({ count: 3 }, 'x')
    expect(markup).toContain('>3<')
  })

  it('hides the badge when count is 0 (hideOnZero default) but still renders the child', () => {
    const markup = wrapper({ count: 0 }, 'child-text')
    expect(markup).toContain('child-text')
    expect(markup).not.toContain('aria-label="0"')
  })

  it('positions top-right by default (top + right offsets)', () => {
    const markup = wrapper({ count: 1 }, 'x')
    expect(markup).toContain('top:-4px')
    expect(markup).toContain('right:-4px')
  })

  it('positions bottom-left when placement="bottom-left"', () => {
    const markup = wrapper({ count: 1, placement: 'bottom-left' }, 'x')
    expect(markup).toContain('bottom:-4px')
    expect(markup).toContain('left:-4px')
  })

  it('forwards the variant down to the badge', () => {
    const markup = wrapper({ count: 1, variant: 'info' }, 'x')
    expect(markup).toContain('cm-bgTone')
  })

  it('forwards className onto the relative wrapper', () => {
    expect(wrapper({ count: 1, className: 'wrap-cls' }, 'x')).toContain('wrap-cls')
  })
})

// @vitest-environment jsdom
/**
 * Unit tests for the Vue `NotificationBadge`, `NotificationDot` and
 * `NotificationWrapper` — a port of
 * `@molecule/app-notification-badge-react/src/__tests__/notification-badge.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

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
              .map((c) => (typeof c === 'function' ? c() : c))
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

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { NotificationBadge } from '../NotificationBadge.js'
import { NotificationDot } from '../NotificationDot.js'
import { NotificationWrapper } from '../NotificationWrapper.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Renders one component and returns the element it mounted into.
 *
 * @param component - The component under test.
 * @param props - Its props.
 * @param children - Its default slot content.
 * @returns The host element holding the rendered markup.
 */
const mount = (
  component: Parameters<typeof h>[0],
  props: Record<string, unknown>,
  children?: () => VNodeChild[],
): HTMLElement => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(
    defineComponent({ render: () => h(component, props, { default: children }) }),
  )
  app.mount(host)
  return host
}

/**
 * Renders one component and returns the markup it produced.
 *
 * @param component - The component under test.
 * @param props - Its props.
 * @param children - Its default slot content.
 * @returns The rendered markup.
 */
const render = (
  component: Parameters<typeof h>[0],
  props: Record<string, unknown>,
  children?: () => VNodeChild[],
): string => mount(component, props, children).innerHTML

describe('NotificationBadge', () => {
  it('renders children after the count inside the styled badge', () => {
    const props = { count: 3, className: 'custom' }
    const slotted = mount(NotificationBadge, props, () => [h('b', 'new')])
    const viaProp = mount(NotificationBadge, { ...props, children: h('b', 'new') })
    for (const root of [slotted.firstElementChild, viaProp.firstElementChild]) {
      expect(root?.classList.contains('custom')).toBe(true)
      expect(root?.classList.contains('cm-roundedFull')).toBe(true)
      expect(root?.textContent).toBe('3new')
      expect(root?.lastElementChild?.localName).toBe('b')
    }
  })

  it('renders the count', () => {
    expect(render(NotificationBadge, { count: 5 })).toContain('>5<')
  })

  it('renders nothing when count is 0 (hideOnZero default)', () => {
    const host = mount(NotificationBadge, { count: 0 })
    expect(host.innerHTML).not.toContain('<span')
    expect(host.textContent).toBe('')
  })

  it('renders nothing for a negative count under the default hideOnZero', () => {
    const host = mount(NotificationBadge, { count: -3 })
    expect(host.innerHTML).not.toContain('<span')
    expect(host.textContent).toBe('')
  })

  it('renders a 0 badge when hideOnZero is false', () => {
    expect(render(NotificationBadge, { count: 0, hideOnZero: false })).toContain('>0<')
  })

  it('clamps to "99+" by default when count exceeds the max', () => {
    expect(render(NotificationBadge, { count: 250 })).toContain('99+')
  })

  it('honours a custom max for the overflow display', () => {
    expect(render(NotificationBadge, { count: 12, max: 9 })).toContain('9+')
  })

  it('shows the raw count when it equals the max (no overflow)', () => {
    expect(render(NotificationBadge, { count: 99 })).toContain('>99<')
  })

  it('sets aria-label to the true count even when display overflows', () => {
    expect(render(NotificationBadge, { count: 250 })).toContain('aria-label="250"')
  })

  it('maps each variant to its background token', () => {
    for (const [variant, bg] of [
      ['error', 'cm-bgTone-error'],
      ['warning', 'cm-bgTone-warning'],
      ['info', 'cm-bgTone-info'],
      ['success', 'cm-bgTone-success'],
      ['neutral', 'cm-surfaceSecondary'],
    ] as const) {
      expect(render(NotificationBadge, { count: 1, variant })).toContain(bg)
    }
  })

  it('gives the neutral variant a visible surface', () => {
    const markup = render(NotificationBadge, { count: 1, variant: 'neutral' })
    expect(markup).toContain('cm-surfaceSecondary')
    // Sanity: the token rides in a class attribute, so the pill is painted.
    expect(markup).toMatch(new RegExp(`class="[^"]*cm-surfaceSecondary`))
  })

  it('defaults to the error variant', () => {
    expect(render(NotificationBadge, { count: 1 })).toContain('cm-bgTone-error')
  })

  it('forwards className', () => {
    expect(render(NotificationBadge, { count: 1, className: 'badge-cls' })).toContain('badge-cls')
  })
})

describe('NotificationDot', () => {
  it('renders decorative children inside the styled dot', () => {
    const props = { className: 'custom' }
    const slotted = mount(NotificationDot, props, () => [h('b', '!')])
    const viaProp = mount(NotificationDot, { ...props, children: h('b', '!') })
    for (const root of [slotted.firstElementChild, viaProp.firstElementChild]) {
      expect(root?.classList.contains('custom')).toBe(true)
      expect(root?.classList.contains('cm-roundedFull')).toBe(true)
      expect(root?.querySelector(':scope > b')?.textContent).toBe('!')
    }
  })

  it('renders by default (visible defaults to true)', () => {
    expect(render(NotificationDot, {})).toContain('<span')
  })

  it('renders nothing when visible is false', () => {
    const host = mount(NotificationDot, { visible: false })
    expect(host.innerHTML).not.toContain('<span')
    expect(host.textContent).toBe('')
  })

  it('is aria-hidden (presence indicator, not announced)', () => {
    expect(render(NotificationDot, {})).toContain('aria-hidden="true"')
  })

  it('maps each variant to its background token', () => {
    expect(render(NotificationDot, { variant: 'success' })).toContain('cm-bgTone-success')
    expect(render(NotificationDot, { variant: 'neutral' })).toContain('cm-surfaceSecondary')
  })

  it('gives the neutral dot a visible surface', () => {
    const markup = render(NotificationDot, { variant: 'neutral' })
    expect(markup).toContain('cm-surfaceSecondary')
  })

  it('defaults to an 8px inline dot', () => {
    const markup = render(NotificationDot, {})
    expect(markup).toContain('width: 8px')
    expect(markup).toContain('display: inline-block')
  })

  it('honours a custom size', () => {
    expect(render(NotificationDot, { size: 14 })).toContain('width: 14px')
  })

  it('absolutely positions at the corner when position="corner"', () => {
    const markup = render(NotificationDot, { position: 'corner' })
    expect(markup).toContain('position: absolute')
    expect(markup).toContain('top: 2px')
    expect(markup).toContain('right: 2px')
  })

  it('forwards className', () => {
    expect(render(NotificationDot, { className: 'dot-cls' })).toContain('dot-cls')
  })
})

describe('NotificationWrapper', () => {
  it('places children before the badge inside the styled wrapper', () => {
    const root = mount(NotificationWrapper, { count: 3, className: 'custom' }, () => [
      h('b', 'Inbox'),
    ]).firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.classList.contains('cm-position')).toBe(true)
    expect(root?.firstElementChild?.localName).toBe('b')
    expect(root?.textContent).toBe('Inbox3')
  })

  it('renders its child', () => {
    const markup = render(NotificationWrapper, { count: 3 }, () => [
      h('button', { 'data-child': '' }, 'inbox'),
    ])
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('inbox')
  })

  it('renders the badge alongside the child when count > 0', () => {
    const markup = render(NotificationWrapper, { count: 3 }, () => ['x'])
    expect(markup).toContain('>3<')
  })

  it('hides the badge when count is 0 (hideOnZero default) but still renders the child', () => {
    const markup = render(NotificationWrapper, { count: 0 }, () => ['child-text'])
    expect(markup).toContain('child-text')
    expect(markup).not.toContain('aria-label="0"')
  })

  it('positions top-right by default (top + right offsets)', () => {
    const markup = render(NotificationWrapper, { count: 1 }, () => ['x'])
    expect(markup).toContain('top: -4px')
    expect(markup).toContain('right: -4px')
  })

  it('positions bottom-left when placement="bottom-left"', () => {
    const markup = render(NotificationWrapper, { count: 1, placement: 'bottom-left' }, () => ['x'])
    expect(markup).toContain('bottom: -4px')
    expect(markup).toContain('left: -4px')
  })

  it('forwards the variant down to the badge', () => {
    const markup = render(NotificationWrapper, { count: 1, variant: 'info' }, () => ['x'])
    expect(markup).toContain('cm-bgTone-info')
  })

  it('forwards className onto the relative wrapper', () => {
    expect(render(NotificationWrapper, { count: 1, className: 'wrap-cls' }, () => ['x'])).toContain(
      'wrap-cls',
    )
  })
})

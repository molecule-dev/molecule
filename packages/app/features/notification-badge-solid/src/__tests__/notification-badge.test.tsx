// @vitest-environment jsdom
/**
 * Unit tests for the Solid `NotificationBadge`, `NotificationDot` and
 * `NotificationWrapper` — a port of
 * `@molecule/app-notification-badge-react/src/__tests__/notification-badge.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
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

const { NotificationBadge } = await import('../NotificationBadge.jsx')
const { NotificationDot } = await import('../NotificationDot.jsx')
const { NotificationWrapper } = await import('../NotificationWrapper.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

/**
 * Renders a view with Solid's browser renderer and returns its container.
 *
 * @param view - The view to render.
 * @returns The container element holding the rendered markup.
 */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

/**
 * Renders a view and returns the markup it produced.
 *
 * @param view - The view to render.
 * @returns The rendered markup.
 */
const html = (view: () => JSX.Element): string => mount(view).innerHTML

describe('NotificationBadge', () => {
  it('renders children after the count inside the styled badge', () => {
    const root = mount(() => (
      <NotificationBadge count={3} className="custom">
        <b>new</b>
      </NotificationBadge>
    )).firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.classList.contains('cm-roundedFull')).toBe(true)
    expect(root?.textContent).toBe('3new')
    expect(root?.lastElementChild?.localName).toBe('b')
  })

  it('renders the count', () => {
    expect(html(() => <NotificationBadge count={5} />)).toContain('>5<')
  })

  it('renders nothing when count is 0 (hideOnZero default)', () => {
    expect(html(() => <NotificationBadge count={0} />)).toBe('')
  })

  it('renders nothing for a negative count under the default hideOnZero', () => {
    expect(html(() => <NotificationBadge count={-3} />)).toBe('')
  })

  it('renders a 0 badge when hideOnZero is false', () => {
    expect(html(() => <NotificationBadge count={0} hideOnZero={false} />)).toContain('>0<')
  })

  it('clamps to "99+" by default when count exceeds the max', () => {
    expect(html(() => <NotificationBadge count={250} />)).toContain('99+')
  })

  it('honours a custom max for the overflow display', () => {
    expect(html(() => <NotificationBadge count={12} max={9} />)).toContain('9+')
  })

  it('shows the raw count when it equals the max (no overflow)', () => {
    expect(html(() => <NotificationBadge count={99} />)).toContain('>99<')
  })

  it('sets aria-label to the true count even when display overflows', () => {
    expect(html(() => <NotificationBadge count={250} />)).toContain('aria-label="250"')
  })

  it('maps each variant to its background token', () => {
    for (const [variant, bg] of [
      ['error', 'cm-bgTone-error'],
      ['warning', 'cm-bgTone-warning'],
      ['info', 'cm-bgTone-info'],
      ['success', 'cm-bgTone-success'],
      ['neutral', 'cm-surfaceSecondary'],
    ] as const) {
      expect(html(() => <NotificationBadge count={1} variant={variant} />)).toContain(bg)
    }
  })

  it('gives the neutral variant a visible surface', () => {
    const markup = html(() => <NotificationBadge count={1} variant="neutral" />)
    expect(markup).toContain('cm-surfaceSecondary')
    // Sanity: the token rides in a class attribute, so the pill is painted.
    expect(markup).toMatch(new RegExp(`class="[^"]*cm-surfaceSecondary`))
  })

  it('defaults to the error variant', () => {
    expect(html(() => <NotificationBadge count={1} />)).toContain('cm-bgTone-error')
  })

  it('forwards className', () => {
    expect(html(() => <NotificationBadge count={1} className="badge-cls" />)).toContain('badge-cls')
  })
})

describe('NotificationDot', () => {
  it('renders decorative children inside the styled dot', () => {
    const root = mount(() => (
      <NotificationDot className="custom">
        <b>!</b>
      </NotificationDot>
    )).firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.classList.contains('cm-roundedFull')).toBe(true)
    expect(root?.querySelector(':scope > b')?.textContent).toBe('!')
  })

  it('renders by default (visible defaults to true)', () => {
    expect(html(() => <NotificationDot />)).toContain('<span')
  })

  it('renders nothing when visible is false', () => {
    expect(html(() => <NotificationDot visible={false} />)).toBe('')
  })

  it('is aria-hidden (presence indicator, not announced)', () => {
    expect(html(() => <NotificationDot />)).toContain('aria-hidden="true"')
  })

  it('maps each variant to its background token', () => {
    expect(html(() => <NotificationDot variant="success" />)).toContain('cm-bgTone-success')
    expect(html(() => <NotificationDot variant="neutral" />)).toContain('cm-surfaceSecondary')
  })

  it('gives the neutral dot a visible surface', () => {
    const markup = html(() => <NotificationDot variant="neutral" />)
    expect(markup).toContain('cm-surfaceSecondary')
  })

  it('defaults to an 8px inline dot', () => {
    const markup = html(() => <NotificationDot />)
    expect(markup).toContain('width: 8px')
    expect(markup).toContain('display: inline-block')
  })

  it('honours a custom size', () => {
    expect(html(() => <NotificationDot size={14} />)).toContain('width: 14px')
  })

  it('absolutely positions at the corner when position="corner"', () => {
    const markup = html(() => <NotificationDot position="corner" />)
    expect(markup).toContain('position: absolute')
    expect(markup).toContain('top: 2px')
    expect(markup).toContain('right: 2px')
  })

  it('forwards className', () => {
    expect(html(() => <NotificationDot className="dot-cls" />)).toContain('dot-cls')
  })
})

describe('NotificationWrapper', () => {
  it('places children before the badge inside the styled wrapper', () => {
    const root = mount(() => (
      <NotificationWrapper count={3} className="custom">
        <b>Inbox</b>
      </NotificationWrapper>
    )).firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.classList.contains('cm-position')).toBe(true)
    expect(root?.firstElementChild?.localName).toBe('b')
    expect(root?.textContent).toBe('Inbox3')
  })

  it('renders its child', () => {
    const markup = html(() => (
      <NotificationWrapper count={3}>
        <button data-child="">inbox</button>
      </NotificationWrapper>
    ))
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('inbox')
  })

  it('renders the badge alongside the child when count > 0', () => {
    const markup = html(() => <NotificationWrapper count={3}>x</NotificationWrapper>)
    expect(markup).toContain('>3<')
  })

  it('hides the badge when count is 0 (hideOnZero default) but still renders the child', () => {
    const markup = html(() => <NotificationWrapper count={0}>child-text</NotificationWrapper>)
    expect(markup).toContain('child-text')
    expect(markup).not.toContain('aria-label="0"')
  })

  it('positions top-right by default (top + right offsets)', () => {
    const markup = html(() => <NotificationWrapper count={1}>x</NotificationWrapper>)
    expect(markup).toContain('top: -4px')
    expect(markup).toContain('right: -4px')
  })

  it('positions bottom-left when placement="bottom-left"', () => {
    const markup = html(() => (
      <NotificationWrapper count={1} placement="bottom-left">
        x
      </NotificationWrapper>
    ))
    expect(markup).toContain('bottom: -4px')
    expect(markup).toContain('left: -4px')
  })

  it('forwards the variant down to the badge', () => {
    const markup = html(() => (
      <NotificationWrapper count={1} variant="info">
        x
      </NotificationWrapper>
    ))
    expect(markup).toContain('cm-bgTone-info')
  })

  it('forwards className onto the relative wrapper', () => {
    expect(
      html(() => (
        <NotificationWrapper count={1} className="wrap-cls">
          x
        </NotificationWrapper>
      )),
    ).toContain('wrap-cls')
  })
})

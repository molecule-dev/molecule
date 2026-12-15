// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `NotificationBadge`, `NotificationDot` and
 * `NotificationWrapper` — a port of
 * `@molecule/app-notification-badge-react/src/__tests__/notification-badge.test.tsx`:
 * the same behavioral assertions, rendered with a real Svelte mount (jsdom)
 * and the bonded ClassMap. Inline styles are set through the CSSOM, so jsdom
 * serializes them as `20px` (the same values React's runtime mount produces).
 *
 * @module
 */
import '@molecule/app-framework-conformance/ui/setup'
import { type Component, createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import { getClassMap } from '@molecule/app-ui'

import NotificationBadge from '../NotificationBadge.svelte'
import NotificationDot from '../NotificationDot.svelte'
import NotificationWrapper from '../NotificationWrapper.svelte'

/** The bonded ClassMap: what it gives for a variant tone is what the badge must carry. */
const classMap = getClassMap()

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/**
 * Mounts a component with the given props and returns the host markup.
 *
 * @param component - The component to mount.
 * @param props - The component props.
 * @returns The markup of the mounted component.
 */
const render = <const Props extends Record<string, unknown>>(
  component: Component<Props>,
  props: Props,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const instance = mount(component, { target: host, props })
  flushSync()
  const markup = host.innerHTML
  unmount(instance)
  host.remove()
  return markup
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('NotificationBadge', () => {
  it('renders children after the count inside the styled badge', () => {
    const markup = render(NotificationBadge, {
      count: 3,
      className: 'custom',
      children: raw('<b>new</b>'),
    })
    const root = new DOMParser().parseFromString(markup, 'text/html').body.firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.className).toContain(classMap.roundedFull)
    expect(root?.textContent).toBe('3new')
    expect(root?.lastElementChild?.localName).toBe('b')
  })

  it('renders the count', () => {
    expect(render(NotificationBadge, { count: 5 })).toContain('>5<')
  })

  it('renders nothing when count is 0 (hideOnZero default)', () => {
    const markup = render(NotificationBadge, { count: 0 })
    expect(markup).not.toContain('<span')
    expect(markup.replace(/<!--[\s\S]*?-->/g, '')).toBe('')
  })

  it('renders nothing for a negative count under the default hideOnZero', () => {
    const markup = render(NotificationBadge, { count: -3 })
    expect(markup).not.toContain('<span')
    expect(markup.replace(/<!--[\s\S]*?-->/g, '')).toBe('')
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
      ['error', classMap.bgTone('error')],
      ['warning', classMap.bgTone('warning')],
      ['info', classMap.bgTone('info')],
      ['success', classMap.bgTone('success')],
      ['neutral', classMap.surfaceSecondary],
    ] as const) {
      expect(render(NotificationBadge, { count: 1, variant })).toContain(bg)
    }
  })

  it('gives the neutral variant a visible surface', () => {
    const markup = render(NotificationBadge, { count: 1, variant: 'neutral' })
    // A real, theme-defined surface token — visible in light and dark themes.
    // Asserting the bond's value pins the token: a class no theme defines (the
    // old neutral background) fails here.
    expect(markup).toContain(classMap.surfaceSecondary)
    // Sanity: the token rides in a class attribute, so the pill is painted.
    expect(markup).toMatch(new RegExp(`class="[^"]*${classMap.surfaceSecondary}`))
  })

  it('defaults to the error variant', () => {
    expect(render(NotificationBadge, { count: 1 })).toContain(classMap.bgTone('error'))
  })

  it('forwards className', () => {
    expect(render(NotificationBadge, { count: 1, className: 'badge-cls' })).toContain('badge-cls')
  })
})

describe('NotificationDot', () => {
  it('renders decorative children inside the styled dot', () => {
    const markup = render(NotificationDot, { className: 'custom', children: raw('<b>!</b>') })
    const root = new DOMParser().parseFromString(markup, 'text/html').body.firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.className).toContain(classMap.roundedFull)
    expect(root?.querySelector(':scope > b')?.textContent).toBe('!')
  })

  it('renders by default (visible defaults to true)', () => {
    expect(render(NotificationDot, {})).toContain('<span')
  })

  it('renders nothing when visible is false', () => {
    const markup = render(NotificationDot, { visible: false })
    expect(markup).not.toContain('<span')
    expect(markup.replace(/<!--[\s\S]*?-->/g, '')).toBe('')
  })

  it('is aria-hidden (presence indicator, not announced)', () => {
    expect(render(NotificationDot, {})).toContain('aria-hidden="true"')
  })

  it('maps each variant to its background token', () => {
    expect(render(NotificationDot, { variant: 'success' })).toContain(classMap.bgTone('success'))
    expect(render(NotificationDot, { variant: 'neutral' })).toContain(classMap.surfaceSecondary)
  })

  it('gives the neutral dot a visible surface', () => {
    const markup = render(NotificationDot, { variant: 'neutral' })
    // The bond's real surface token: a class no theme defines fails here.
    expect(markup).toContain(classMap.surfaceSecondary)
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
    const markup = render(NotificationWrapper, {
      count: 3,
      className: 'custom',
      children: raw('<b>Inbox</b>'),
    })
    const root = new DOMParser().parseFromString(markup, 'text/html').body.firstElementChild
    expect(root?.classList.contains('custom')).toBe(true)
    expect(root?.className).toContain(classMap.position('relative'))
    expect(root?.firstElementChild?.localName).toBe('b')
    expect(root?.textContent).toBe('Inbox3')
  })

  it('renders its child', () => {
    const markup = render(NotificationWrapper, {
      count: 3,
      children: raw('<button data-child>inbox</button>'),
    })
    expect(markup).toContain('data-child')
    expect(markup).toContain('inbox')
  })

  it('renders the badge alongside the child when count > 0', () => {
    const markup = render(NotificationWrapper, { count: 3, children: raw('x') })
    expect(markup).toContain('>3<')
  })

  it('hides the badge when count is 0 (hideOnZero default) but still renders the child', () => {
    const markup = render(NotificationWrapper, { count: 0, children: raw('child-text') })
    expect(markup).toContain('child-text')
    expect(markup).not.toContain('aria-label="0"')
  })

  it('positions top-right by default (top + right offsets)', () => {
    const markup = render(NotificationWrapper, { count: 1, children: raw('x') })
    expect(markup).toContain('top: -4px')
    expect(markup).toContain('right: -4px')
  })

  it('positions bottom-left when placement="bottom-left"', () => {
    const markup = render(NotificationWrapper, {
      count: 1,
      placement: 'bottom-left',
      children: raw('x'),
    })
    expect(markup).toContain('bottom: -4px')
    expect(markup).toContain('left: -4px')
  })

  it('forwards the variant down to the badge', () => {
    const markup = render(NotificationWrapper, { count: 1, variant: 'info', children: raw('x') })
    expect(markup).toContain(classMap.bgTone('info'))
  })

  it('forwards className onto the relative wrapper', () => {
    expect(
      render(NotificationWrapper, { count: 1, className: 'wrap-cls', children: raw('x') }),
    ).toContain('wrap-cls')
  })
})

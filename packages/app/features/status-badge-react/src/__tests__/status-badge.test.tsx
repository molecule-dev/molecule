import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap giving each accessed member a `cm-` token, so tests can
// assert which cm.* member a class came from without naming the class of any
// styling library. `badge({ variant })` names its argument
// (`cm-badge-success`), so a color can only appear when the code calls
// `cm.badge({ variant })`. It also records every token it handed out: a class
// in the markup that is not one of them was written by the component itself,
// which `ownClasses` finds.
const given = vi.hoisted(() => new Set<string>())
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
        if (prop === 'badge') {
          return (opts?: { variant?: string }) => {
            const token = `cm-badge-${opts?.variant ?? 'default'}`
            given.add(token)
            return token
          }
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Badge: ({
    children,
    color,
    className,
  }: {
    children?: ReactNode
    color?: string
    className?: string
  }) => createElement('span', { 'data-badge': '', 'data-color': color, className }, children),
}))

const { StatusBadge } = await import('../StatusBadge.js')
const { StatusPill } = await import('../StatusPill.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/** Every class token the markup carries, in document order. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

describe('StatusBadge', () => {
  it('renders the ui-appearance Badge by default with the kind-mapped color', () => {
    const markup = html(createElement(StatusBadge, { kind: 'success', children: 'Open' }))
    expect(markup).toContain('data-badge=""')
    expect(markup).toContain('data-color="success"')
    expect(markup).toContain('Open')
  })

  it('maps the neutral kind to the secondary Badge color', () => {
    const markup = html(createElement(StatusBadge, { kind: 'neutral', children: 'Archived' }))
    expect(markup).toContain('data-color="secondary"')
  })

  it('renders a plain <span> pill (no Badge) for the uppercase-pill appearance', () => {
    const markup = html(
      createElement(StatusBadge, {
        kind: 'error',
        appearance: 'uppercase-pill',
        children: 'Failed',
      }),
    )
    expect(markup).not.toContain('data-badge')
    expect(markup).toContain('cm-uppercase')
    expect(markup).toContain('Failed')
  })

  // Regression: the pill used to color through dead container-only tokens
  // that exist in no theme, so it rendered colorless. Every kind must now
  // color through `cm.badge({ variant })`, and nothing outside the ClassMap
  // may appear at all (the `ownClasses` sweep covers the dead tokens).
  it.each([
    ['success', 'cm-badge-success'],
    ['warning', 'cm-badge-warning'],
    ['error', 'cm-badge-error'],
    ['info', 'cm-badge-info'],
    ['neutral', 'cm-badge-secondary'],
  ] as const)('colors the %s uppercase-pill through cm.badge({ variant })', (kind, colorToken) => {
    const markup = html(
      createElement(StatusBadge, { kind, appearance: 'uppercase-pill', children: 'X' }),
    )
    // The kind's badge token is emitted for this kind…
    expect(markup).toContain(colorToken)
    // …and the pill carries nothing outside the ClassMap.
    expect(ownClasses(markup)).toEqual([])
  })

  it('renders the leading icon', () => {
    const markup = html(
      createElement(StatusBadge, { children: 'X', icon: createElement('i', { 'data-icon': '' }) }),
    )
    expect(markup).toContain('data-icon=""')
  })

  it('forwards className in both appearances', () => {
    expect(html(createElement(StatusBadge, { children: 'X', className: 'sb-cls' }))).toContain(
      'sb-cls',
    )
    expect(
      html(
        createElement(StatusBadge, {
          children: 'X',
          appearance: 'uppercase-pill',
          className: 'sb-cls',
        }),
      ),
    ).toContain('sb-cls')
  })
})

describe('StatusPill', () => {
  it('renders its children', () => {
    const markup = html(createElement(StatusPill, { children: 'Pending' }))
    expect(markup).toContain('Pending')
  })

  it('renders the leading dot by default and omits it when dot={false}', () => {
    const withDot = html(createElement(StatusPill, { kind: 'success', children: 'X' }))
    expect(withDot).toContain('aria-hidden')
    const without = html(createElement(StatusPill, { children: 'X', dot: false }))
    expect(without).not.toContain('aria-hidden')
  })

  it('forwards className', () => {
    const markup = html(createElement(StatusPill, { children: 'X', className: 'sp-cls' }))
    expect(markup).toContain('sp-cls')
  })
})

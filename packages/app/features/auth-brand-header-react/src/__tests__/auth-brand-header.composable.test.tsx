/**
 * Composability of `AuthBrandHeaderChip`: the `children` a consumer composes
 * inside the chip, and the `className` it merges onto the root. The same tests
 * run against every framework's port (`check-framework-conformance` holds the
 * titles equal).
 *
 * @module
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that gives each accessed member a `cm-` prefixed token (e.g.
// `cm-bgPrimary`), so tests can assert which cm.* member a class came from
// without naming the class of any styling library.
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
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { AuthBrandHeaderChip } = await import('../AuthBrandHeader.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="chip-extra">extra</span>'

/** The classes of the chip's root element (the first tag of the markup). */
const rootClasses = (props: { className?: string }): string[] => {
  const rootTag = /^<div\b[^>]*>/.exec(
    html(createElement(AuthBrandHeaderChip, { icon: 'star', ...props })),
  )?.[0]
  return (rootTag ? /\bclass="([^"]*)"/.exec(rootTag)?.[1]?.split(' ') : undefined) ?? []
}

describe('AuthBrandHeaderChip composability', () => {
  it('renders children inside the chip, after its icon', () => {
    const plain = html(createElement(AuthBrandHeaderChip, { icon: 'star' }))
    const composed = html(
      createElement(
        AuthBrandHeaderChip,
        { icon: 'star' },
        createElement('span', { 'data-mol-id': 'chip-extra' }, 'extra'),
      ),
    )
    // The same chip, with the child inside the root after the icon: no wrapper
    // element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = rootClasses({})
    const merged = rootClasses({ className: 'parity-cls' })
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

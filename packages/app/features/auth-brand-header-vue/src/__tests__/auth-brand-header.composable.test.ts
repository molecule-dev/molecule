// @vitest-environment jsdom
/**
 * Composability of the Vue `AuthBrandHeaderChip`: the `children` a consumer
 * composes inside the chip (the default slot, or a `children` prop), and the
 * `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// Proxy ClassMap giving each accessed member a `cm-` prefixed token (e.g.
// `cm-bgPrimary`), so tests can assert which cm.* class was applied without a
// real bond — the same mock the React package's own tests use.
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

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { AuthBrandHeaderChip } from '../AuthBrandHeader.js'
import type { AuthBrandHeaderChipProps } from '../types.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="chip-extra">extra</span>'

/** What a mounted chip shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Vue anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a chip and reads it. */
const renderChip = (props: AuthBrandHeaderChipProps, children?: VNodeChild[]): Rendered => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(
    defineComponent({
      render: () =>
        h(AuthBrandHeaderChip, props, children ? { default: () => children } : undefined),
    }),
  )
  app.mount(host)
  const root = host.firstElementChild as HTMLElement | null
  if (!root) throw new Error('the brand header chip did not render')
  const rendered: Rendered = {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
  app.unmount()
  host.remove()
  return rendered
}

describe('AuthBrandHeaderChip composability', () => {
  it('renders children inside the chip, after its icon', () => {
    const plain = renderChip({ icon: 'star' }).markup
    const composed = renderChip({ icon: 'star' }, [
      h('span', { 'data-mol-id': 'chip-extra' }, 'extra'),
    ]).markup
    // The `children` prop carries the same content.
    const fromProp = renderChip({
      icon: 'star',
      children: h('span', { 'data-mol-id': 'chip-extra' }, 'extra'),
    }).markup
    // The same chip, with the child inside the root after the icon: no wrapper
    // element, nothing else moved.
    for (const markup of [composed, fromProp]) {
      expect(markup).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
    }
  })

  it('merges className onto the root element', () => {
    const plain = renderChip({ icon: 'star' }).classes
    const merged = renderChip({ icon: 'star', className: 'parity-cls' }).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

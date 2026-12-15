// @vitest-environment jsdom
/**
 * Composability of the Vue `AuditLogRow`: the `children` a consumer composes into
 * the row (the default slot, or a `children` prop), and the `className` it merges
 * onto the root. The same tests run against every framework's port
 * (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert which cm.* member a class came from without naming the class
// of any styling library.
const given = vi.hoisted(() => new Set<string>())
/** The ClassMap members the component reads as a class, without a call. */
const CLASS_MEMBERS = vi.hoisted(() => new Set(['flex1', 'cursorPointer']))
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
        return CLASS_MEMBERS.has(String(prop)) ? token : (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { AuditLogRow } from '../AuditLogRow.js'
import type { AuditLogEntry, AuditLogRowProps } from '../types.js'

afterEach(() => {
  document.body.innerHTML = ''
})

const entry = (): AuditLogEntry => ({
  id: '1',
  actor: 'alice',
  action: 'updated',
  timestamp: '10:30',
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="row-extra">extra</span>'

/** What a mounted row shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Vue anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a row and reads it. */
const renderRow = (props: AuditLogRowProps, children?: VNodeChild[]): Rendered => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(
    defineComponent({
      render: () => h(AuditLogRow, props, children ? { default: () => children } : undefined),
    }),
  )
  app.mount(host)
  const root = host.querySelector<HTMLElement>('[data-mol-id="audit-log-row"]')
  if (!root) throw new Error('the audit log row did not render')
  const rendered: Rendered = {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
  app.unmount()
  host.remove()
  return rendered
}

describe('AuditLogRow composability', () => {
  it('renders children after the entry, at the end of the row', () => {
    const plain = renderRow({ entry: entry() }).markup
    const composed = renderRow({ entry: entry() }, [
      h('span', { 'data-mol-id': 'row-extra' }, 'extra'),
    ]).markup
    // The `children` prop carries the same content.
    const fromProp = renderRow({
      entry: entry(),
      children: h('span', { 'data-mol-id': 'row-extra' }, 'extra'),
    }).markup
    // The same row, with the child inside the root after everything the entry
    // rendered: no wrapper element, nothing else moved.
    for (const markup of [composed, fromProp]) {
      expect(markup).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
    }
  })

  it('merges className onto the root element', () => {
    const plain = renderRow({ entry: entry() }).classes
    const merged = renderRow({ entry: entry(), className: 'parity-cls' }).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

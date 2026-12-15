/**
 * Composability of `AuditLogRow`: the `children` a consumer composes into the row,
 * and the `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

const { AuditLogRow } = await import('../AuditLogRow.js')
import type { AuditLogEntry } from '../AuditLogRow.js'

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const entry = (): AuditLogEntry => ({
  id: '1',
  actor: 'alice',
  action: 'updated',
  timestamp: '10:30',
})

/** The content a consumer composes into the row. */
const extra = (): Parameters<typeof renderToStaticMarkup>[0] =>
  createElement('span', { 'data-mol-id': 'row-extra' }, 'extra')

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="row-extra">extra</span>'

/** The classes of the row's root element (the first tag of the markup). */
const rootClasses = (props: { className?: string }): string[] => {
  const rootTag = /^<div\b[^>]*>/.exec(
    html(createElement(AuditLogRow, { entry: entry(), ...props })),
  )?.[0]
  return (rootTag ? /\bclass="([^"]*)"/.exec(rootTag)?.[1]?.split(' ') : undefined) ?? []
}

describe('AuditLogRow composability', () => {
  it('renders children after the entry, at the end of the row', () => {
    const plain = html(createElement(AuditLogRow, { entry: entry() }))
    const composed = html(createElement(AuditLogRow, { entry: entry() }, extra()))
    // The same row, with the child inside the root after everything the entry
    // rendered: no wrapper element, nothing else moved.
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

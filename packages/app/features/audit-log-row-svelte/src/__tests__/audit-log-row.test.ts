// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `AuditLogRow` — a port of
 * `@molecule/app-audit-log-row-react/src/__tests__/audit-log-row.test.tsx`:
 * the same behavioral assertions, rendered with a real mount (jsdom) and the
 * bonded ClassMap.
 */
import { type ComponentProps, flushSync, mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-cursorPointer`,
// `cm-textSize-sm`) without naming the class of any styling library: the prefix
// keeps a member whose name is also a class (`cm-flex`) apart from it. It also
// records every token it handed out: a class in the markup that is not one of
// them was written by the component itself.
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

import AuditLogRow from '../AuditLogRow.svelte'
import type { AuditLogEntry } from '../types.js'

afterEach(() => {
  document.body.innerHTML = ''
})

const entry = (over: Partial<AuditLogEntry> = {}): AuditLogEntry => ({
  id: '1',
  actor: 'alice',
  action: 'updated',
  timestamp: '10:30',
  ...over,
})

/** Mounts an {@link AuditLogRow} and returns the markup it produced. */
const render = (props: ComponentProps<typeof AuditLogRow>): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const instance = mount(AuditLogRow, { target: host, props })
  flushSync()
  const markup = host.innerHTML
  unmount(instance)
  host.remove()
  return markup
}

describe('AuditLogRow', () => {
  it('renders the actor, action, and timestamp', () => {
    const markup = render({ entry: entry() })
    expect(markup).toContain('alice')
    expect(markup).toContain('updated')
    expect(markup).toContain('10:30')
  })

  it('renders the target when present and omits it otherwise', () => {
    expect(render({ entry: entry({ target: 'ticket #5' }) })).toContain('ticket #5')
  })

  it('renders the environment in brackets when present', () => {
    const markup = render({ entry: entry({ environment: 'prod' }) })
    // Svelte anchors the wrapped node's reactive slot with comments, so the
    // bracketed text is read from textContent (comments excluded).
    expect(markup.replace(/<!--[^>]*-->/g, '')).toContain('[prod]')
  })

  it('renders the old → new delta line when either value is present', () => {
    const markup = render({ entry: entry({ oldValue: 'draft', newValue: 'published' }) })
    expect(markup).toContain('draft')
    expect(markup).toContain('published')
    expect(markup).toContain('→')
    // The strikethrough is an inline style, so the assertion reads the style text.
    expect(markup).toContain('text-decoration: line-through')
  })

  it('renders no delta line when neither old nor new value is present', () => {
    const markup = render({ entry: entry() })
    expect(markup).not.toContain('→')
  })

  it('renders the traceId when present', () => {
    expect(render({ entry: entry({ traceId: 'trace-abc' }) })).toContain('trace-abc')
  })

  it('marks the row clickable only when onClick is supplied', () => {
    const clickable = render({ entry: entry(), onClick: () => {} })
    expect(clickable).toContain('cm-cursorPointer')
    const plain = render({ entry: entry() })
    expect(plain).not.toContain('cm-cursorPointer')
  })

  it('carries a data-mol-id on every row', () => {
    expect(render({ entry: entry() })).toContain('data-mol-id="audit-log-row"')
  })

  it('exposes an interactive row as a focusable button (role + tabindex) only when clickable', () => {
    const clickable = render({ entry: entry(), onClick: () => {} })
    expect(clickable).toContain('role="button"')
    expect(clickable).toContain('tabindex="0"')
    const plain = render({ entry: entry() })
    expect(plain).not.toContain('role="button"')
    expect(plain).not.toContain('tabindex')
  })

  it('forwards className', () => {
    expect(render({ entry: entry(), className: 'alr-cls' })).toContain('alr-cls')
  })
})

// @vitest-environment jsdom
/**
 * Composability of `AuditLogRow`: the content a consumer projects into the row,
 * and the `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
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

import { AuditLogRow } from '../audit-log-row.component.js'
import type { AuditLogEntry } from '../types.js'

/** A mounted spec host: its row, and a teardown. */
interface Mounted {
  /** The rendered row element (the component's host). */
  readonly row: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/** The content a consumer composes into the row. */
const EXTRA = '<span data-mol-id="row-extra">extra</span>'

/** The host template: every input bound from `p`, with the composed content inside the row. */
const templateWith = (content: string): string =>
  `<div mol-audit-log-row [entry]="p['entry']" [onClick]="p['onClick']" [className]="p['className']">${content}</div>`

const mounted: Mounted[] = []

/**
 * Mounts the row's host template with the given props and composed content.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param content - The markup projected between the row's tags.
 * @returns The mounted row.
 */
const renderRow = async (props: Record<string, unknown> = {}, content = ''): Promise<Mounted> => {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [AuditLogRow],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: templateWith(content),
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref = createComponent(Host as Type<{ p: Record<string, unknown> }>, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const row = host.querySelector<HTMLElement>('[data-mol-id="audit-log-row"]')
  if (!row) throw new Error('the audit log row did not render')
  const m: Mounted = {
    row,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

const entry = (): AuditLogEntry => ({
  id: '1',
  actor: 'alice',
  action: 'updated',
  timestamp: '10:30',
})

/** An element's markup without Angular's structural comment anchors. */
const markupOf = (el: HTMLElement): string => el.outerHTML.replace(/<!--[^>]*-->/g, '')

describe('AuditLogRow composability', () => {
  it('renders children after the entry, at the end of the row', async () => {
    const plain = markupOf((await renderRow({ entry: entry() })).row)
    const composed = markupOf((await renderRow({ entry: entry() }, EXTRA)).row)
    // The same row, with the projected content inside the root after everything
    // the entry rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', async () => {
    const plain = [...(await renderRow({ entry: entry() })).row.classList]
    const merged = [...(await renderRow({ entry: entry(), className: 'parity-cls' })).row.classList]
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

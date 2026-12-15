// @vitest-environment jsdom
/**
 * Composability of `AuthBrandHeaderChip`: the content a consumer projects inside
 * the chip, and the `className` it merges onto the root. The same tests run
 * against every framework's port (`check-framework-conformance` holds the
 * titles equal).
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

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

const { AuthBrandHeaderChip } = await import('../index.js')

/** A mounted spec host: its chip, and a teardown. */
interface Mounted {
  /** The rendered chip (the component's host element). */
  readonly chip: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/** The content a consumer composes inside the chip. */
const EXTRA = '<span data-mol-id="chip-extra">extra</span>'

/** The host template: every input bound from `p`, with the composed content inside the chip. */
const templateWith = (content: string): string =>
  `<div mol-auth-brand-header-chip [icon]="p['icon']" [chipGradient]="p['chipGradient']" [chipShape]="p['chipShape']" [className]="p['className']">${content}</div>`

const mounted: Mounted[] = []

/**
 * Mounts the chip's host template with the given props and composed content.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param content - The markup projected between the chip's tags.
 * @returns The mounted chip.
 */
const mountChip = async (props: Record<string, unknown>, content = ''): Promise<Mounted> => {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [AuthBrandHeaderChip],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: templateWith(content),
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const chip = host.firstElementChild as HTMLElement | null
  if (!chip) throw new Error('the brand header chip did not render')
  const m: Mounted = {
    chip,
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
  document.body.innerHTML = ''
})

/** An element's markup without Angular's structural comment anchors. */
const markupOf = (el: HTMLElement): string => el.outerHTML.replace(/<!--[^>]*-->/g, '')

describe('AuthBrandHeaderChip composability', () => {
  it('renders children inside the chip, after its icon', async () => {
    const plain = markupOf((await mountChip({ icon: 'star' })).chip)
    const composed = markupOf((await mountChip({ icon: 'star' }, EXTRA)).chip)
    // The same chip, with the projected content inside the root after the
    // icon: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', async () => {
    const plain = [...(await mountChip({ icon: 'star' })).chip.classList]
    const merged = [...(await mountChip({ icon: 'star', className: 'parity-cls' })).chip.classList]
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

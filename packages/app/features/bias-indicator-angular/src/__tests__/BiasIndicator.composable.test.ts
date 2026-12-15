// @vitest-environment jsdom
/**
 * Composability of `BiasIndicator`: the content a consumer projects at the end
 * of the indicator, and the `className` it merges onto the root. The same tests
 * run against every framework's port (`check-framework-conformance` holds the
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

// A permissive ClassMap proxy: `cn(...)` joins truthy strings; every other
// accessed member returns its name as a class token.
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
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import { provideDomPlacement } from '@molecule/app-angular'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

const { BiasIndicator } = await import('../bias-indicator.component.js')

/** The two variants, and the tag each one renders as its root. */
const variants = [
  { compact: false, tag: 'div' },
  { compact: true, tag: 'span' },
] as const

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="bias-extra">extra</span>'

/** A mounted spec host: its root, and a teardown. */
interface Mounted {
  /** The rendered root element. */
  readonly root: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

const mounted: Mounted[] = []

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
  document.body.innerHTML = ''
  setProvider(createSimpleI18nProvider('en'))
})

/**
 * Mounts a {@link BiasIndicator} with the given props and projected content.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param content - The markup projected between the component's tags.
 * @returns The mounted root element.
 */
const mountIndicator = async (props: Record<string, unknown>, content = ''): Promise<Mounted> => {
  setProvider(createSimpleI18nProvider('en'))
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [BiasIndicator],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<mol-bias-indicator [bias]="p['bias']" [reliability]="p['reliability']" [compact]="p['compact']" [className]="p['className']" [dataMolId]="p['dataMolId']">${content}</mol-bias-indicator>`,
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
  const root = host.querySelector<HTMLElement>('[data-mol-id="bias-indicator"]')
  if (!root) throw new Error('the bias indicator did not render')
  const entry: Mounted = {
    root,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
  mounted.push(entry)
  return entry
}

/** An element's markup without Angular's structural comment anchors. */
const markupOf = (el: HTMLElement): string => el.outerHTML.replace(/<!--[^>]*-->/g, '')

/** The markup of a root with the composed content appended inside its closing tag. */
const withExtra = (markup: string, tag: string): string =>
  markup.replace(new RegExp(`</${tag}>$`), `${EXTRA}</${tag}>`)

describe('BiasIndicator composability', () => {
  it('renders children at the end of the indicator, in both variants', async () => {
    for (const { compact, tag } of variants) {
      const plain = markupOf((await mountIndicator({ bias: 0.3, compact })).root)
      const composed = markupOf((await mountIndicator({ bias: 0.3, compact }, EXTRA)).root)
      // The same indicator, with the child inside the root after everything the
      // indicator rendered: no wrapper element, nothing else moved.
      expect(composed, tag).toBe(withExtra(plain, tag))
    }
  })

  it('merges className onto the root element', async () => {
    for (const { compact, tag } of variants) {
      const plain = [...(await mountIndicator({ bias: 0.3, compact })).root.classList]
      const merged = [
        ...(await mountIndicator({ bias: 0.3, compact, className: 'parity-cls' })).root.classList,
      ]
      // The component's own classes stay first; the caller's class is appended.
      expect(plain.length, tag).toBeGreaterThan(0)
      expect(plain, tag).not.toContain('parity-cls')
      expect([...merged].sort(), tag).toEqual([...plain, 'parity-cls'].sort())
    }
  })
})

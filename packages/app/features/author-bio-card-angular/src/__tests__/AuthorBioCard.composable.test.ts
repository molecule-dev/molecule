// @vitest-environment jsdom

/**
 * Composability of `AuthorBioCard`: the content a consumer projects under the
 * author row, and the `className` it merges onto the root. The same tests run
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

// Proxy ClassMap echoing each accessed member back as its token (e.g. `flex`),
// so tests can assert which cm.* class was applied without a real bond — the
// same mock the React suite uses.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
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

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      let s = opts?.defaultValue ?? key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          s = s.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return s
    },
  }),
}))

// Stand-ins for the UI kit's Avatar and Button: empty elements under the
// selectors the card's template uses.
vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { Component } = await import('@angular/core')
  const options = { changeDetection: ChangeDetectionStrategy.Eager, standalone: true }
  class MockAvatar {}
  class MockButton {}
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Avatar: Component({ ...options, selector: 'div[mol-avatar]', template: '' })(MockAvatar),
    Button: Component({ ...options, selector: 'button[mol-button]', template: '' })(MockButton),
  }
})

const { AuthorBioCard } = await import('../author-bio-card.component.js')

/** A mounted spec host: its card, and a teardown. */
interface Mounted {
  /** The rendered card (the component's host element). */
  readonly card: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/** The content a consumer composes under the author row. */
const EXTRA = '<span data-mol-id="card-extra">extra</span>'

/** The host template: every input bound from `p`, with the composed content inside the card. */
const templateWith = (content: string): string =>
  `<div mol-author-bio-card [author]="p['author']" [layout]="p['layout']" [className]="p['className']">${content}</div>`

const mounted: Mounted[] = []

/**
 * Mounts the card's host template with the given props and composed content.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param content - The markup projected between the card's tags.
 * @returns The mounted card.
 */
const mountCard = async (props: Record<string, unknown>, content = ''): Promise<Mounted> => {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [AuthorBioCard],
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
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const card = host.querySelector<HTMLElement>('div[mol-author-bio-card]')
  if (!card) throw new Error('the author bio card did not render')
  const m: Mounted = {
    card,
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

const baseAuthor = {
  id: 'alice',
  name: 'Alice Example',
  bio: 'Writes about distributed systems.',
}

const layouts = ['compact', 'full'] as const

/** An element's markup without Angular's structural comment anchors. */
const markupOf = (el: HTMLElement): string => el.outerHTML.replace(/<!--[^>]*-->/g, '')

describe('AuthorBioCard composability', () => {
  it('renders children under the author row, inside the card, in both layouts', async () => {
    for (const layout of layouts) {
      const plain = markupOf((await mountCard({ author: baseAuthor, layout })).card)
      const composed = markupOf((await mountCard({ author: baseAuthor, layout }, EXTRA)).card)
      // The same card, with the projected content inside the root under
      // everything the card rendered: no wrapper element, nothing else moved.
      expect(composed, layout).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
    }
  })

  it('merges className onto the root element', async () => {
    for (const layout of layouts) {
      const plain = [...(await mountCard({ author: baseAuthor, layout })).card.classList]
      const merged = [
        ...(await mountCard({ author: baseAuthor, layout, className: 'parity-cls' })).card
          .classList,
      ]
      // The root's own classes stay first; the caller's class is appended.
      expect(plain, layout).not.toContain('parity-cls')
      expect(merged.slice(0, -1), layout).toEqual(plain)
      expect(merged.at(-1), layout).toBe('parity-cls')
    }
  })
})

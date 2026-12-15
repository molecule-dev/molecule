// @vitest-environment jsdom

/**
 * Composability of the Vue `<AuthorBioCard>`: the `children` a consumer composes
 * under the author row (the default slot, or a `children` prop), and the
 * `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

// A permissive ClassMap proxy that echoes the member back as its token — the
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

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { AuthorBioCard } from '../AuthorBioCard.js'
import type { AuthorBioCardAuthor } from '../types.js'

const apps: Array<{ app: ReturnType<typeof createApp>; host: HTMLElement }> = []

beforeEach(() => {
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  for (const { app, host } of apps.splice(0)) {
    app.unmount()
    host.remove()
  }
  document.body.innerHTML = ''
})

const baseAuthor = {
  id: 'alice',
  name: 'Alice Example',
  bio: 'Writes about distributed systems.',
}

const layouts = ['compact', 'full'] as const

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="card-extra">extra</span>'

/** What a mounted card shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Vue anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a card and reads its root (the real UI kit's Card). */
const mountCard = (
  props: {
    author: AuthorBioCardAuthor
    layout?: 'compact' | 'full'
    className?: string
    children?: VNodeChild
  },
  children?: VNodeChild[],
): Rendered => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(
    defineComponent({
      render: () => h(AuthorBioCard, props, children ? { default: () => children } : undefined),
    }),
  )
  app.mount(host)
  apps.push({ app, host })
  const root = host.firstElementChild as HTMLElement | null
  if (!root) throw new Error('the author bio card did not render')
  return {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
}

describe('AuthorBioCard composability', () => {
  it('renders children under the author row, inside the card, in both layouts', () => {
    for (const layout of layouts) {
      const props = { author: baseAuthor, layout }
      const plain = mountCard(props).markup
      const composed = mountCard(props, [
        h('span', { 'data-mol-id': 'card-extra' }, 'extra'),
      ]).markup
      // The `children` prop carries the same content.
      const fromProp = mountCard({
        ...props,
        children: h('span', { 'data-mol-id': 'card-extra' }, 'extra'),
      }).markup
      // The same card, with the child inside the root under everything the
      // card rendered: no wrapper element, nothing else moved.
      for (const markup of [composed, fromProp]) {
        expect(markup, layout).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
      }
    }
  })

  it('merges className onto the root element', () => {
    for (const layout of layouts) {
      const plain = mountCard({ author: baseAuthor, layout }).classes
      const merged = mountCard({ author: baseAuthor, layout, className: 'parity-cls' }).classes
      // The root's own classes stay first; the caller's class is appended.
      expect(plain, layout).not.toContain('parity-cls')
      expect(merged.slice(0, -1), layout).toEqual(plain)
      expect(merged.at(-1), layout).toBe('parity-cls')
    }
  })
})

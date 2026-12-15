// @vitest-environment jsdom
/**
 * Composability of the Svelte `OAuthButtons`: the `children` a consumer composes
 * under the provider buttons, and the `className` it merges onto the root. The
 * same tests run against every framework's port (`check-framework-conformance`
 * holds the titles equal).
 *
 * @module
 */

import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// `useOAuth` is hoisted so tests can vary the provider list.
const { mockUseOAuth } = vi.hoisted(() => ({ mockUseOAuth: vi.fn() }))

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
        if (prop === 'textError') return 'textError'
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The row's components call `useTranslation`; the wrapper calls `useOAuth`.
  useTranslation: () => ({
    t: (_key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      let out = opts?.defaultValue ?? _key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          out = out.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v))
        }
      }
      return out
    },
  }),
  useOAuth: mockUseOAuth,
}))

vi.mock('@molecule/app-oauth-logos-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthProviderLogo: (await import('./LogoStub.svelte')).default,
}))

import OAuthButtons from '../OAuthButtons.svelte'

/** A snippet rendering fixed markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="oauth-extra">extra</span>'

/** What a mounted row shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Svelte anchors blocks with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a row with one provider and reads its root. */
const mountRow = (props: ComponentProps<typeof OAuthButtons>): Rendered => {
  mockUseOAuth.mockReturnValue({ providers: ['github'], redirect: () => {} })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const instance = mount(OAuthButtons, { target: container, props })
  flushSync()
  const root = container.querySelector<HTMLElement>('div')
  if (!root) throw new Error('the OAuth row did not render')
  const rendered: Rendered = {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
  void unmount(instance)
  container.remove()
  return rendered
}

afterEach(() => {
  // Each test scripts the hook itself; a reset keeps one test's calls out of the next.
  mockUseOAuth.mockReset()
  document.body.innerHTML = ''
})

describe('OAuthButtons composability', () => {
  it('renders children under the provider buttons, at the end of the row', () => {
    const plain = mountRow({ oauthConfig: {} }).markup
    const composed = mountRow({ oauthConfig: {}, children: raw(EXTRA) }).markup
    // The same row, with the child inside the root under everything the row
    // rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = mountRow({ oauthConfig: {} }).classes
    const merged = mountRow({ oauthConfig: {}, className: 'parity-cls' }).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

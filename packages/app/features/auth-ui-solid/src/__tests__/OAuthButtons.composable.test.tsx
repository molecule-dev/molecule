// @vitest-environment jsdom
/**
 * Composability of the Solid `<OAuthButtons>`: the `children` a consumer composes
 * under the provider buttons, and the `className` it merges onto the root. The
 * same tests run against every framework's port (`check-framework-conformance`
 * holds the titles equal).
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Stub the wired classmap so getClassMap() returns deterministic strings
// without requiring the full @molecule/app-ui-tailwind bond.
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

// `useOAuth` is hoisted so tests can vary the provider list.
const { mockUseOAuth } = vi.hoisted(() => ({ mockUseOAuth: vi.fn() }))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
  useOAuth: mockUseOAuth,
}))

vi.mock('@molecule/app-oauth-logos-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthProviderLogo: (props: { provider: string }) => (
    <svg data-logo="" data-provider={props.provider} />
  ),
}))

const { OAuthButtons } = await import('../OAuthButtons.jsx')

const mounts: (() => void)[] = []

afterEach(() => {
  for (const dispose of mounts.splice(0)) dispose()
  document.body.innerHTML = ''
  // Each test scripts the hook itself; a reset keeps one test's calls out of the next.
  mockUseOAuth.mockReset()
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="oauth-extra">extra</span>'

/** What a mounted row shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Solid anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a row with one provider and reads its root. */
const mountRow = (view: () => JSX.Element): Rendered => {
  mockUseOAuth.mockReturnValue({ providers: ['github'], redirect: () => {} })
  const container = document.createElement('div')
  document.body.appendChild(container)
  mounts.push(render(view, container))
  const root = container.firstElementChild as HTMLElement | null
  if (!root) throw new Error('the OAuth row did not render')
  return {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
}

describe('OAuthButtons composability', () => {
  it('renders children under the provider buttons, at the end of the row', () => {
    const plain = mountRow(() => <OAuthButtons oauthConfig={{}} />).markup
    const composed = mountRow(() => (
      <OAuthButtons oauthConfig={{}}>
        <span data-mol-id="oauth-extra">extra</span>
      </OAuthButtons>
    )).markup
    // The same row, with the child inside the root under everything the row
    // rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = mountRow(() => <OAuthButtons oauthConfig={{}} />).classes
    const merged = mountRow(() => <OAuthButtons oauthConfig={{}} className="parity-cls" />).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

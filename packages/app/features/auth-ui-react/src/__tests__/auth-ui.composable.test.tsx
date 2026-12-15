/**
 * Composability of `OAuthButtons`: the `children` a consumer composes under the
 * provider buttons, and the `className` it merges onto the root. The same tests
 * run against every framework's port (`check-framework-conformance` holds the
 * titles equal).
 *
 * @module
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
  useOAuth: mockUseOAuth,
}))

vi.mock('@molecule/app-oauth-logos-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthProviderLogo: ({ provider }: { provider: string }) =>
    createElement('svg', { 'data-logo': '', 'data-provider': provider }),
}))

const { OAuthButtons } = await import('../OAuthButtons.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

afterEach(() => {
  // Each test scripts the hook itself; a reset keeps one test's calls out of the next.
  mockUseOAuth.mockReset()
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="oauth-extra">extra</span>'

/** The classes of the row's root element (the first tag of the markup). */
const rootClasses = (props: { className?: string }): string[] => {
  const rootTag = /^<div\b[^>]*>/.exec(
    html(createElement(OAuthButtons, { oauthConfig: {}, ...props })),
  )?.[0]
  return (rootTag ? /\bclass="([^"]*)"/.exec(rootTag)?.[1]?.split(' ') : undefined) ?? []
}

describe('OAuthButtons composability', () => {
  it('renders children under the provider buttons, at the end of the row', () => {
    mockUseOAuth.mockReturnValue({ providers: ['github'], redirect: () => {} })
    const plain = html(createElement(OAuthButtons, { oauthConfig: {} }))
    const composed = html(
      createElement(
        OAuthButtons,
        { oauthConfig: {} },
        createElement('span', { 'data-mol-id': 'oauth-extra' }, 'extra'),
      ),
    )
    // The same row, with the child inside the root under everything the row
    // rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    mockUseOAuth.mockReturnValue({ providers: ['github'], redirect: () => {} })
    const plain = rootClasses({})
    const merged = rootClasses({ className: 'parity-cls' })
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

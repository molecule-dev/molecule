// @vitest-environment jsdom
/**
 * Composability of the Vue `<OAuthButtons />`: the `children` a consumer composes
 * under the provider buttons (the default slot, or a `children` prop), and the
 * `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { InterpolationValues } from '@molecule/app-i18n'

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

vi.mock('@molecule/app-vue', async (importOriginal) => {
  const { interpolate } = await import('@molecule/app-i18n')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useTranslation: () => ({
      t: (key: string, values: InterpolationValues = {}, opts?: { defaultValue?: string }) =>
        interpolate(opts?.defaultValue ?? key, values),
    }),
    useOAuth: mockUseOAuth,
  }
})

vi.mock('@molecule/app-oauth-logos-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    OAuthProviderLogo: defineComponent({
      name: 'OAuthProviderLogo',
      props: { provider: { type: String, required: true } },
      setup: (props) => () => h('svg', { 'data-logo': '', 'data-provider': props.provider }),
    }),
  }
})

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import type { OAuthButtonsProps } from '../OAuthButtons.js'

const { OAuthButtons } = await import('../OAuthButtons.js')

afterEach(() => {
  document.body.innerHTML = ''
  // Each test scripts the hook itself; a reset keeps one test's calls out of the next.
  mockUseOAuth.mockReset()
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="oauth-extra">extra</span>'

/** What a mounted row shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Vue anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a row with one provider and reads its root. */
const renderRow = (props: OAuthButtonsProps, children?: VNodeChild[]): Rendered => {
  mockUseOAuth.mockReturnValue({ providers: { value: ['github'] }, redirect: () => {} })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(OAuthButtons, props, children) }))
  app.mount(host)
  const root = host.firstElementChild as HTMLElement | null
  if (!root) throw new Error('the OAuth row did not render')
  const rendered: Rendered = {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
  app.unmount()
  host.remove()
  return rendered
}

describe('OAuthButtons composability', () => {
  it('renders children under the provider buttons, at the end of the row', () => {
    const plain = renderRow({ oauthConfig: {} }).markup
    const composed = renderRow({ oauthConfig: {} }, [
      h('span', { 'data-mol-id': 'oauth-extra' }, 'extra'),
    ]).markup
    // The `children` prop carries the same content.
    const fromProp = renderRow({
      oauthConfig: {},
      children: h('span', { 'data-mol-id': 'oauth-extra' }, 'extra'),
    }).markup
    // The same row, with the child inside the root under everything the row
    // rendered: no wrapper element, nothing else moved.
    for (const markup of [composed, fromProp]) {
      expect(markup).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
    }
  })

  it('merges className onto the root element', () => {
    const plain = renderRow({ oauthConfig: {} }).classes
    const merged = renderRow({ oauthConfig: {}, className: 'parity-cls' }).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

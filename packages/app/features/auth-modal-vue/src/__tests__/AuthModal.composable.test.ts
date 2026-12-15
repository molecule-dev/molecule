// @vitest-environment jsdom
/**
 * Composability of `AuthModal` and `AuthModalMount`: extra `children` rendered
 * at the end of the modal body, and `className` forwarded to the modal dialog.
 * Port of `@molecule/app-auth-modal-react/src/__tests__/AuthModal.composable.test.tsx`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick } from 'vue'

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ isAuthenticated: { value: false }, refresh: vi.fn() }),
  useAuthClient: () => ({ isAuthenticated: () => true, getUser: () => null }),
  useLogin: () => ({ status: { value: 'idle' }, error: { value: null }, login: vi.fn() }),
  useSignup: () => ({ status: { value: 'idle' }, error: { value: null }, signup: vi.fn() }),
  useI18nError: () => ({ value: null }),
  useOAuth: () => ({ providers: { value: [] }, loginViaPopup: vi.fn() }),
  useTranslation: () => ({
    t: (key: string, _values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-auth-shell-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: { value: { email: '' } },
    setField: vi.fn(),
    clear: vi.fn(),
  }),
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'cn') {
            return (...cls: unknown[]) =>
              cls
                .flat(Infinity)
                .filter((c) => typeof c === 'string' && c.length > 0)
                .join(' ')
          }
          return Object.assign(() => String(prop), { toString: () => String(prop) })
        },
      },
    ),
}))

vi.mock('@molecule/app-ui-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Modal: defineComponent({
    name: 'Modal',
    props: { open: Boolean, className: String },
    setup:
      (props, { slots }) =>
      () =>
        props.open
          ? h(
              'div',
              {
                'data-modal': '',
                class: ['modal-base', props.className].filter(Boolean).join(' '),
              },
              slots.default?.(),
            )
          : null,
  }),
  Icon: defineComponent({ name: 'Icon', setup: () => () => null }),
  Button: defineComponent({
    name: 'Button',
    props: { type: String },
    setup:
      (props, { slots }) =>
      () =>
        h('button', { type: props.type }, slots.default?.()),
  }),
}))

vi.mock('@molecule/app-oauth-buttons-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthButtons: defineComponent({ name: 'OAuthButtons', setup: () => () => null }),
  OAuthDivider: defineComponent({ name: 'OAuthDivider', setup: () => () => null }),
}))

import { AuthModal } from '../AuthModal.js'
import { AuthModalMount } from '../AuthModalMount.js'

const EXTRA = '<span data-mol-id="auth-extra">extra</span>'

const cleanups: (() => void)[] = []

/** Mounts a render function into a fresh div on `document.body`. */
function mountRender(renderFn: () => ReturnType<typeof h>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ setup: () => renderFn }))
  app.mount(host)
  cleanups.push(() => {
    app.unmount()
    host.remove()
  })
  return host
}

const stripComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, '')

beforeEach(() => {
  window.history.replaceState({}, '', '/')
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
})

describe('AuthModal and AuthModalMount composability', () => {
  it('renders AuthModal children at the end of the modal body', () => {
    const plainHost = mountRender(() =>
      h(AuthModal, { open: true, onClose: () => {}, oauthConfig: {} }),
    )
    const plain = stripComments(
      plainHost.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML,
    )

    const composedHost = mountRender(() =>
      h(
        AuthModal,
        { open: true, onClose: () => {}, oauthConfig: {} },
        { default: () => [h('span', { 'data-mol-id': 'auth-extra' }, 'extra')] },
      ),
    )
    const composed = stripComments(
      composedHost.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML,
    )

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AuthModal className onto the modal dialog', () => {
    const plainHost = mountRender(() =>
      h(AuthModal, { open: true, onClose: () => {}, oauthConfig: {} }),
    )
    const plain = [...plainHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    const mergedHost = mountRender(() =>
      h(AuthModal, { open: true, onClose: () => {}, oauthConfig: {}, className: 'parity-cls' }),
    )
    const merged = [...mergedHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('forwards AuthModalMount children to the opened modal body', async () => {
    mountRender(() =>
      h('div', [
        h(
          AuthModalMount,
          { oauthConfig: {} },
          { default: () => [h('span', { 'data-mol-id': 'auth-extra' }, 'extra')] },
        ),
        h('a', { href: '/login', 'data-testid': 'cta' }, 'Log in'),
      ]),
    )
    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await nextTick()

    const body = document.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!
    expect(body).not.toBeNull()
    expect(body.lastElementChild?.outerHTML).toBe(EXTRA)
  })

  it('forwards AuthModalMount className to the opened modal dialog', async () => {
    mountRender(() =>
      h('div', [
        h(AuthModalMount, { oauthConfig: {}, className: 'parity-cls' }),
        h('a', { href: '/login', 'data-testid': 'cta' }, 'Log in'),
      ]),
    )
    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await nextTick()

    const modal = document.querySelector<HTMLElement>('[data-modal]')!
    expect(modal).not.toBeNull()
    expect([...modal.classList]).toContain('parity-cls')
  })
})

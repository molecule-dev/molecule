// @vitest-environment jsdom
/**
 * Composability of `AuthModal` and `AuthModalMount`: extra `children` rendered
 * at the end of the modal body, and `className` forwarded to the modal dialog.
 * Port of `@molecule/app-auth-modal-react/src/__tests__/AuthModal.composable.test.tsx`.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ isAuthenticated: () => false, refresh: vi.fn() }),
  useAuthClient: () => ({ isAuthenticated: () => true, getUser: () => null }),
  useLogin: () => ({ status: () => 'idle', error: () => null, login: vi.fn() }),
  useSignup: () => ({ status: () => 'idle', error: () => null, signup: vi.fn() }),
  useI18nError: () => () => null,
  useOAuth: () => ({ providers: [], loginViaPopup: vi.fn() }),
  useTranslation: () => ({
    t: (key: string, _values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-auth-shell-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: () => ({ email: '' }),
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

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Modal: (props: { open: boolean; className?: string; children?: JSX.Element }) => (
    <>
      {props.open ? (
        <div data-modal="" class={['modal-base', props.className].filter(Boolean).join(' ')}>
          {props.children}
        </div>
      ) : null}
    </>
  ),
  Icon: () => null,
  Button: (props: { type?: 'button' | 'submit' | 'reset' | 'menu'; children?: JSX.Element }) => (
    <button type={props.type}>{props.children}</button>
  ),
}))

vi.mock('@molecule/app-oauth-buttons-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthButtons: () => null,
  OAuthDivider: () => null,
}))

import { AuthModal } from '../AuthModal.jsx'
import { AuthModalMount } from '../AuthModalMount.jsx'

const EXTRA = '<span data-mol-id="auth-extra">extra</span>'

const disposes: (() => void)[] = []

/** Mounts a Solid tree into a fresh div on `document.body`. */
function mountTree(fn: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const dispose = render(fn, host)
  disposes.push(() => {
    dispose()
    host.remove()
  })
  return host
}

beforeEach(() => {
  window.history.replaceState({}, '', '/')
})

afterEach(() => {
  for (const fn of disposes.splice(0)) fn()
  document.body.innerHTML = ''
})

describe('AuthModal and AuthModalMount composability', () => {
  it('renders AuthModal children at the end of the modal body', () => {
    const plainHost = mountTree(() => <AuthModal open onClose={() => {}} oauthConfig={{}} />)
    const plain = plainHost.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML

    const composedHost = mountTree(() => (
      <AuthModal open onClose={() => {}} oauthConfig={{}}>
        <span data-mol-id="auth-extra">extra</span>
      </AuthModal>
    ))
    const composed = composedHost.querySelector<HTMLElement>(
      '[data-mol-id="auth-modal-body"]',
    )!.outerHTML

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AuthModal className onto the modal dialog', () => {
    const plainHost = mountTree(() => <AuthModal open onClose={() => {}} oauthConfig={{}} />)
    const plain = [...plainHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    const mergedHost = mountTree(() => (
      <AuthModal open onClose={() => {}} oauthConfig={{}} className="parity-cls" />
    ))
    const merged = [...mergedHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('forwards AuthModalMount children to the opened modal body', () => {
    mountTree(() => (
      <>
        <AuthModalMount oauthConfig={{}}>
          <span data-mol-id="auth-extra">extra</span>
        </AuthModalMount>
        <a href="/login" data-testid="cta">
          Log in
        </a>
      </>
    ))
    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))

    const body = document.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!
    expect(body).not.toBeNull()
    expect(body.lastElementChild?.outerHTML).toBe(EXTRA)
  })

  it('forwards AuthModalMount className to the opened modal dialog', () => {
    mountTree(() => (
      <>
        <AuthModalMount oauthConfig={{}} className="parity-cls" />
        <a href="/login" data-testid="cta">
          Log in
        </a>
      </>
    ))
    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))

    const modal = document.querySelector<HTMLElement>('[data-modal]')!
    expect(modal).not.toBeNull()
    expect([...modal.classList]).toContain('parity-cls')
  })
})

// @vitest-environment jsdom
/**
 * Composability of `AuthModal` and `AuthModalMount`: extra `children` rendered
 * at the end of the modal body, and `className` forwarded to the modal dialog.
 * The same tests run against every framework's port (`check-framework-conformance`
 * holds the titles equal).
 *
 * @module
 */

import { cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ isAuthenticated: false, refresh: vi.fn() }),
  useAuthClient: () => ({ isAuthenticated: () => true, getUser: () => null }),
  useLogin: () => ({ status: 'idle', error: null, login: vi.fn() }),
  useSignup: () => ({ status: 'idle', error: null, signup: vi.fn() }),
  useI18nError: () => null,
  useOAuth: () => ({ providers: [], loginViaPopup: vi.fn() }),
  useTranslation: () => ({
    t: (key: string, _values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-auth-shell-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: { email: '' },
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
          if (prop === 'textMuted' || prop === 'textSuccess' || prop === 'authFormError') {
            return String(prop)
          }
          return Object.assign(() => String(prop), { toString: () => String(prop) })
        },
      },
    ),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Modal: ({
    open,
    className,
    children,
  }: {
    open: boolean
    className?: string
    children?: ReactNode
  }) =>
    open ? (
      <div data-modal="" className={['modal-base', className].filter(Boolean).join(' ')}>
        {children}
      </div>
    ) : null,
  Icon: () => null,
  Button: ({ children, type }: { children?: ReactNode; type?: 'button' | 'submit' }) => (
    <button type={type}>{children}</button>
  ),
}))

vi.mock('@molecule/app-oauth-buttons-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthButtons: () => null,
  OAuthDivider: () => null,
}))

import { AuthModal } from '../AuthModal.js'
import { AuthModalMount } from '../AuthModalMount.js'

const EXTRA = '<span data-mol-id="auth-extra">extra</span>'

beforeEach(() => {
  window.history.replaceState({}, '', '/')
})

afterEach(() => {
  cleanup()
})

describe('AuthModal and AuthModalMount composability', () => {
  it('renders AuthModal children at the end of the modal body', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      <AuthModal open onClose={() => {}} oauthConfig={{}} />,
    )
    const plain = plainHost.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML
    unmountPlain()

    const { container: composedHost } = render(
      <AuthModal open onClose={() => {}} oauthConfig={{}}>
        <span data-mol-id="auth-extra">extra</span>
      </AuthModal>,
    )
    const composed = composedHost.querySelector<HTMLElement>(
      '[data-mol-id="auth-modal-body"]',
    )!.outerHTML

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AuthModal className onto the modal dialog', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      <AuthModal open onClose={() => {}} oauthConfig={{}} />,
    )
    const plain = [...plainHost.querySelector<HTMLElement>('[data-modal]')!.classList]
    unmountPlain()

    const { container: mergedHost } = render(
      <AuthModal open onClose={() => {}} oauthConfig={{}} className="parity-cls" />,
    )
    const merged = [...mergedHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('forwards AuthModalMount children to the opened modal body', () => {
    render(
      <>
        <AuthModalMount oauthConfig={{}}>
          <span data-mol-id="auth-extra">extra</span>
        </AuthModalMount>
        <a href="/login" data-testid="cta">
          Log in
        </a>
      </>,
    )
    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    fireEvent.click(cta)

    const body = document.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!
    expect(body).not.toBeNull()
    expect(body.lastElementChild?.outerHTML).toBe(EXTRA)
  })

  it('forwards AuthModalMount className to the opened modal dialog', () => {
    render(
      <>
        <AuthModalMount oauthConfig={{}} className="parity-cls" />
        <a href="/login" data-testid="cta">
          Log in
        </a>
      </>,
    )
    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    fireEvent.click(cta)

    const modal = document.querySelector<HTMLElement>('[data-modal]')!
    expect(modal).not.toBeNull()
    expect([...modal.classList]).toContain('parity-cls')
  })
})

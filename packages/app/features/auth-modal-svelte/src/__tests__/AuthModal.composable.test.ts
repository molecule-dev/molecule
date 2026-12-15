// @vitest-environment jsdom
/**
 * Composability of `AuthModal` and `AuthModalMount`: extra `children` rendered
 * at the end of the modal body, and `className` forwarded to the modal dialog.
 * Port of `@molecule/app-auth-modal-react/src/__tests__/AuthModal.composable.test.tsx`.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const writableOf = <T>(initial: T): { subscribe: (run: (v: T) => void) => () => void } => ({
  subscribe(run) {
    run(initial)
    return () => undefined
  },
})

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ isAuthenticated: writableOf(false), refresh: vi.fn() }),
  useAuthClient: () => ({ isAuthenticated: () => true, getUser: () => null }),
  useLogin: () => ({ status: writableOf('idle'), error: writableOf(null), login: vi.fn() }),
  useSignup: () => ({ status: writableOf('idle'), error: writableOf(null), signup: vi.fn() }),
  useI18nError: () => writableOf(null),
  useOAuth: () => ({ providers: [], loginViaPopup: vi.fn() }),
  useTranslation: () => ({
    t: (key: string, _values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-auth-shell-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: writableOf({ email: '' }),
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

vi.mock('@molecule/app-ui-svelte', async (importOriginal) => {
  const { default: Button } = await import('./stubs/ButtonStub.svelte')
  const { default: Modal } = await import('./stubs/ModalStub.svelte')
  const Icon = () => null
  return { ...(await importOriginal<Record<string, unknown>>()), Button, Modal, Icon }
})

vi.mock('@molecule/app-oauth-buttons-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthButtons: () => null,
  OAuthDivider: () => null,
}))

import AuthModal from '../AuthModal.svelte'
import AuthModalMount from '../AuthModalMount.svelte'

const EXTRA = '<span data-mol-id="auth-extra">extra</span>'

const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const mounted: { instance: Record<string, unknown>; host: HTMLElement }[] = []

const stripComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, '')

function mountComp(
  component: typeof AuthModal | typeof AuthModalMount,
  props: Record<string, unknown>,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const instance = mount(component as never, { target: host, props })
  flushSync()
  mounted.push({ instance, host })
  return host
}

beforeEach(() => {
  window.history.replaceState({}, '', '/')
})

afterEach(async () => {
  for (const m of mounted.splice(0)) {
    await unmount(m.instance)
    m.host.remove()
  }
  document.body.innerHTML = ''
})

describe('AuthModal and AuthModalMount composability', () => {
  it('renders AuthModal children at the end of the modal body', () => {
    const plainHost = mountComp(AuthModal, { open: true, onClose: () => {}, oauthConfig: {} })
    const plain = stripComments(
      plainHost.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML,
    )

    const composedHost = mountComp(AuthModal, {
      open: true,
      onClose: () => {},
      oauthConfig: {},
      children: raw(EXTRA),
    })
    const composed = stripComments(
      composedHost.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML,
    )

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AuthModal className onto the modal dialog', () => {
    const plainHost = mountComp(AuthModal, { open: true, onClose: () => {}, oauthConfig: {} })
    const plain = [...plainHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    const mergedHost = mountComp(AuthModal, {
      open: true,
      onClose: () => {},
      oauthConfig: {},
      className: 'parity-cls',
    })
    const merged = [...mergedHost.querySelector<HTMLElement>('[data-modal]')!.classList]

    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('forwards AuthModalMount children to the opened modal body', () => {
    mountComp(AuthModalMount, { oauthConfig: {}, children: raw(EXTRA) })
    const cta = document.createElement('a')
    cta.href = '/login'
    document.body.appendChild(cta)
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    flushSync()

    const body = document.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!
    expect(body).not.toBeNull()
    expect(body.lastElementChild?.outerHTML).toBe(EXTRA)
  })

  it('forwards AuthModalMount className to the opened modal dialog', () => {
    mountComp(AuthModalMount, { oauthConfig: {}, className: 'parity-cls' })
    const cta = document.createElement('a')
    cta.href = '/login'
    document.body.appendChild(cta)
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    flushSync()

    const modal = document.querySelector<HTMLElement>('[data-modal]')!
    expect(modal).not.toBeNull()
    expect([...modal.classList]).toContain('parity-cls')
  })
})

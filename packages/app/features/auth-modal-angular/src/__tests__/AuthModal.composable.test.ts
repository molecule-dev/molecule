// @vitest-environment jsdom
/**
 * Composability of `AuthModal` and `AuthModalMount`: extra `children` rendered
 * at the end of the modal body, and `className` forwarded to the modal dialog.
 * Port of `@molecule/app-auth-modal-react/src/__tests__/AuthModal.composable.test.tsx`.
 *
 * @module
 */

import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AngularUI from '@molecule/app-ui-angular'

import { flush, type RenderedFixture, renderFixture } from './render.js'
import { ButtonStub, IconStub, ModalStub, OAuthButtonsStub, OAuthDividerStub } from './stubs.js'

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ isAuthenticated: () => false, refresh: vi.fn() }),
  useAuthClient: () => ({ isAuthenticated: () => true, getUser: () => null }),
  useLogin: () => ({ status: 'idle', error: null, login: vi.fn() }),
  useSignup: () => ({ status: 'idle', error: null, signup: vi.fn() }),
  useI18nError: () => () => null,
  useOAuth: () => ({ providers: [], loginViaPopup: vi.fn() }),
  useTranslation: () => ({
    t: (key: string, _values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-auth-shell-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: () => ({ email: '' }),
    setField: vi.fn(),
    clear: vi.fn(),
  }),
}))

vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { elementTarget } = await importOriginal<typeof AngularUI>()
  const stubs = await import('./stubs.js')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Modal: stubs.ModalStub,
    Icon: stubs.IconStub,
    Button: stubs.ButtonStub,
    elementTarget,
  }
})

vi.mock('@molecule/app-oauth-buttons-angular', async (importOriginal) => {
  const stubs = await import('./stubs.js')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    OAuthButtons: stubs.OAuthButtonsStub,
    OAuthDivider: stubs.OAuthDividerStub,
  }
})

import { AuthModal } from '../auth-modal.component.js'
import { AuthModalMount } from '../auth-modal-mount.component.js'

const EXTRA = '<span data-mol-id="auth-extra">extra</span>'

const mounted: RenderedFixture[] = []

const stripComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, '')

beforeEach(() => {
  window.history.replaceState({}, '', '/')
})

afterEach(async () => {
  for (const fixture of mounted.splice(0)) await fixture.destroy()
  document.body.innerHTML = ''
})

describe('AuthModal and AuthModalMount composability', () => {
  it('renders AuthModal children at the end of the modal body', async () => {
    const plainFixture = await renderFixture(
      `<mol-auth-modal [open]="true" [oauthConfig]="p['oauthConfig']"></mol-auth-modal>`,
      { oauthConfig: {} },
      [AuthModal, ModalStub, IconStub, ButtonStub, OAuthButtonsStub, OAuthDividerStub],
    )
    mounted.push(plainFixture)
    await flush(plainFixture)
    const plain = stripComments(
      plainFixture.host.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML,
    )

    const composedFixture = await renderFixture(
      `<mol-auth-modal [open]="true" [oauthConfig]="p['oauthConfig']">${EXTRA}</mol-auth-modal>`,
      { oauthConfig: {} },
      [AuthModal, ModalStub, IconStub, ButtonStub, OAuthButtonsStub, OAuthDividerStub],
    )
    mounted.push(composedFixture)
    await flush(composedFixture)
    const composed = stripComments(
      composedFixture.host.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!.outerHTML,
    )

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AuthModal className onto the modal dialog', async () => {
    const plainFixture = await renderFixture(
      `<mol-auth-modal [open]="true" [oauthConfig]="p['oauthConfig']"></mol-auth-modal>`,
      { oauthConfig: {} },
      [AuthModal, ModalStub, IconStub, ButtonStub, OAuthButtonsStub, OAuthDividerStub],
    )
    mounted.push(plainFixture)
    await flush(plainFixture)
    const plainModal = plainFixture.host.querySelector<HTMLElement>('mol-modal > div')!
    const plain = [...plainModal.classList]

    const mergedFixture = await renderFixture(
      `<mol-auth-modal [open]="true" [oauthConfig]="p['oauthConfig']" [className]="p['className']"></mol-auth-modal>`,
      { oauthConfig: {}, className: 'parity-cls' },
      [AuthModal, ModalStub, IconStub, ButtonStub, OAuthButtonsStub, OAuthDividerStub],
    )
    mounted.push(mergedFixture)
    await flush(mergedFixture)
    const mergedModal = mergedFixture.host.querySelector<HTMLElement>('mol-modal > div')!
    const merged = [...mergedModal.classList]

    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('forwards AuthModalMount children to the opened modal body', async () => {
    const fixture = await renderFixture(
      `<a href="/login" data-testid="cta">Log in</a><mol-auth-modal-mount [oauthConfig]="p['oauthConfig']">${EXTRA}</mol-auth-modal-mount>`,
      { oauthConfig: {} },
      [
        AuthModalMount,
        AuthModal,
        ModalStub,
        IconStub,
        ButtonStub,
        OAuthButtonsStub,
        OAuthDividerStub,
      ],
    )
    mounted.push(fixture)
    await flush(fixture)

    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flush(fixture)

    const body = document.querySelector<HTMLElement>('[data-mol-id="auth-modal-body"]')!
    expect(body).not.toBeNull()
    expect(body.lastElementChild?.outerHTML).toBe(EXTRA)
  })

  it('forwards AuthModalMount className to the opened modal dialog', async () => {
    const fixture = await renderFixture(
      `<a href="/login" data-testid="cta">Log in</a><mol-auth-modal-mount [oauthConfig]="p['oauthConfig']" [className]="p['className']"></mol-auth-modal-mount>`,
      { oauthConfig: {}, className: 'parity-cls' },
      [
        AuthModalMount,
        AuthModal,
        ModalStub,
        IconStub,
        ButtonStub,
        OAuthButtonsStub,
        OAuthDividerStub,
      ],
    )
    mounted.push(fixture)
    await flush(fixture)

    const cta = document.querySelector<HTMLAnchorElement>('[data-testid="cta"]')!
    cta.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flush(fixture)

    const modal = document.querySelector<HTMLElement>('mol-modal > div')!
    expect(modal).not.toBeNull()
    expect([...modal.classList]).toContain('parity-cls')
  })
})

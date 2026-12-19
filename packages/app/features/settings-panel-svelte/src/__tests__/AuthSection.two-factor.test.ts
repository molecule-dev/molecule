// @vitest-environment jsdom
/**
 * An API without a two-factor provider serves no `verify-two-factor` route, so a scaffold without
 * one renders the section with `twoFactor={false}`: an Enable button there only answers 404.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { flushSync, mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getClassMap } from '@molecule/app-ui'

import AuthSection from '../AuthSection.svelte'
import { SettingsPanelContext } from '../context.js'
import LogOutDeleteSection from '../LogOutDeleteSection.svelte'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }))
const userState = vi.hoisted(() => ({
  current: { id: 'user-1' } as { id: string; oauthServer?: string } | null,
}))
vi.mock('@molecule/app-svelte', async (importOriginal) => {
  const { readable } = await import('svelte/store')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useAuth: () => ({ user: readable(userState.current), logout: vi.fn() }),
    useRouter: () => ({ navigate: vi.fn() }),
    useChangePassword: () => ({
      status: readable('idle'),
      error: readable(null),
      changePassword: vi.fn(),
      reset: vi.fn(),
    }),
    useHttpClient: () => http,
    useTranslation: () => ({
      t: (key: string, _values?: unknown, options?: { defaultValue?: string }) =>
        options?.defaultValue ?? key,
    }),
  }
})

const mounted: Array<() => void> = []

/**
 * Mount the section.
 *
 * @param props - The section's props.
 * @returns The container it renders into.
 */
function mountSection(props: { twoFactor?: boolean } = {}): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const instance = mount(AuthSection, { target: container, props })
  flushSync()
  mounted.push(() => {
    void unmount(instance)
    container.remove()
  })
  return container
}

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  userState.current = { id: 'user-1' }
  vi.resetAllMocks()
})

describe('AuthSection two-factor row', () => {
  it('shows the row and reads the 2FA status by default', () => {
    http.get.mockReturnValue(new Promise(() => {}))
    const container = mountSection()
    expect(container.textContent).toContain('Two-factor authentication')
    expect(http.get).toHaveBeenCalledWith('/api/users/me')
  })

  it('shows only the password change when twoFactor is false', () => {
    const container = mountSection({ twoFactor: false })
    expect(container.textContent).toContain('Change password')
    expect(container.textContent).not.toContain('Two-factor authentication')
    expect(http.get).not.toHaveBeenCalled()
  })

  it('renders nothing and makes no status request when signed out', () => {
    userState.current = null
    const container = mountSection()
    expect(container.textContent).toBe('')
    expect(http.get).not.toHaveBeenCalled()
  })

  it('hides LogOutDeleteSection when signed out', () => {
    userState.current = null
    const container = document.createElement('div')
    document.body.appendChild(container)
    const instance = mount(LogOutDeleteSection, {
      target: container,
      context: new Map([[SettingsPanelContext, { onClose: vi.fn() }]]),
    })
    flushSync()
    mounted.push(() => {
      void unmount(instance)
      container.remove()
    })
    expect(container.textContent).not.toContain('Sign out')
    expect(container.textContent).not.toContain('Delete account')
  })

  it('styles Sign out as primary and Delete account as error', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const instance = mount(LogOutDeleteSection, {
      target: container,
      context: new Map([[SettingsPanelContext, { onClose: vi.fn() }]]),
    })
    flushSync()
    mounted.push(() => {
      void unmount(instance)
      container.remove()
    })
    const cm = getClassMap()
    const logoutBtn = container.querySelector<HTMLButtonElement>('[data-mol-id="user-menu-logout"]')
    const deleteBtn = container.querySelector<HTMLButtonElement>(
      '[data-mol-id="user-menu-delete-account"]',
    )
    expect(logoutBtn?.className).toBe(
      cm.button({ variant: 'solid', color: 'primary', size: 'md', fullWidth: true }),
    )
    expect(deleteBtn?.className).toBe(
      cm.button({ variant: 'solid', color: 'error', size: 'md', fullWidth: true }),
    )
  })
})

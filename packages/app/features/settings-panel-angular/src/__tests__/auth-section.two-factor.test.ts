// @vitest-environment jsdom

/**
 * An API without a two-factor provider serves no `verify-two-factor` route, so a scaffold without
 * one renders the section with `[twoFactor]="false"`: an Enable button there only answers 404.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  signal,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AppAngular from '@molecule/app-angular'
import { provideDomPlacement } from '@molecule/app-angular'
import { createSimpleI18nProvider, setProvider as setI18nProvider } from '@molecule/app-i18n'
import { type IconSet, setIconSet } from '@molecule/app-icons'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { AuthSection } from '../auth-section.component.js'
import { LogOutDeleteSection } from '../log-out-delete-section.component.js'
import { SettingsContainer } from '../settings-container.component.js'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }))
const userState = vi.hoisted(() => ({
  current: { id: 'user-1' } as { id: string; oauthServer?: string } | null,
}))
vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<typeof AppAngular>()),
  useAuth: () => ({ user: signal(userState.current), logout: vi.fn() }),
  useRouter: () => ({ navigate: vi.fn() }),
  useChangePassword: () => ({
    status: 'idle',
    error: null,
    changePassword: vi.fn(),
    reset: vi.fn(),
  }),
  useHttpClient: () => http,
}))

const destroys: Array<() => void> = []

/**
 * Mount the section.
 *
 * @param twoFactor - The section's `twoFactor` input, or undefined for the default.
 * @returns The container it renders into.
 */
async function mount(twoFactor?: boolean): Promise<HTMLElement> {
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<unknown> = createComponent(AuthSection as Type<unknown>, {
    environmentInjector: appRef.injector,
  })
  if (twoFactor !== undefined) ref.setInput('twoFactor', twoFactor)
  const container = document.createElement('div')
  document.body.appendChild(container)
  container.appendChild(ref.location.nativeElement as HTMLElement)
  appRef.attachView(ref.hostView)
  appRef.tick()
  await Promise.resolve()
  appRef.tick()
  destroys.push(() => {
    appRef.destroy()
    container.remove()
  })
  return container
}

/** Every icon the modal asks for, as one plain glyph. */
const iconSet = new Proxy({} as IconSet, {
  get: () => ({ paths: [{ d: 'M6 18L18 6' }], viewBox: '0 0 24 24' }),
})

beforeEach(() => {
  setClassMap(classMap)
  setIconSet(iconSet)
  setI18nProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  for (const destroy of destroys.splice(0)) destroy()
  userState.current = { id: 'user-1' }
  vi.resetAllMocks()
})

describe('AuthSection two-factor row', () => {
  it('shows the row and reads the 2FA status by default', async () => {
    http.get.mockReturnValue(new Promise(() => {}))
    const container = await mount()
    expect(container.textContent).toContain('Two-factor authentication')
    expect(http.get).toHaveBeenCalledWith('/api/users/me')
  })

  it('shows only the password change when twoFactor is false', async () => {
    const container = await mount(false)
    expect(container.textContent).toContain('Change password')
    expect(container.textContent).not.toContain('Two-factor authentication')
    expect(http.get).not.toHaveBeenCalled()
  })

  it('renders nothing and makes no status request when signed out', async () => {
    userState.current = null
    const container = await mount()
    expect(container.textContent).toBe('')
    expect(http.get).not.toHaveBeenCalled()
  })

  it('hides LogOutDeleteSection when signed out', async () => {
    userState.current = null
    const Host = Component({
      selector: 'mol-test-logout-host',
      standalone: true,
      changeDetection: ChangeDetectionStrategy.Eager,
      imports: [SettingsContainer, LogOutDeleteSection],
      template: `<div mol-settings-container [onClose]="onClose"><mol-log-out-delete-section></mol-log-out-delete-section></div>`,
    })(
      class TestLogoutHost {
        onClose = vi.fn()
      },
    )
    const appRef: ApplicationRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref: ComponentRef<unknown> = createComponent(Host as Type<unknown>, {
      environmentInjector: appRef.injector,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    container.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()
    await Promise.resolve()
    appRef.tick()
    destroys.push(() => {
      appRef.destroy()
      container.remove()
    })
    expect(container.textContent).not.toContain('Sign out')
    expect(container.textContent).not.toContain('Delete account')
  })

  it('styles Sign out as primary and Delete account as error', async () => {
    const Host = Component({
      selector: 'mol-test-logout-style-host',
      standalone: true,
      changeDetection: ChangeDetectionStrategy.Eager,
      imports: [SettingsContainer, LogOutDeleteSection],
      template: `<div mol-settings-container [onClose]="onClose"><mol-log-out-delete-section></mol-log-out-delete-section></div>`,
    })(
      class TestLogoutStyleHost {
        onClose = vi.fn()
      },
    )
    const appRef: ApplicationRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref: ComponentRef<unknown> = createComponent(Host as Type<unknown>, {
      environmentInjector: appRef.injector,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    container.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()
    await Promise.resolve()
    appRef.tick()
    destroys.push(() => {
      appRef.destroy()
      container.remove()
    })
    const signOutBtn = container.querySelector<HTMLButtonElement>(
      '[data-mol-id="user-menu-logout"]',
    )
    const deleteBtn = container.querySelector<HTMLButtonElement>(
      '[data-mol-id="user-menu-delete-account"]',
    )
    expect(signOutBtn).not.toBeNull()
    expect(deleteBtn).not.toBeNull()
    const tokens = (cls: string): string[] =>
      [...new Set(cls.trim().split(/\s+/).filter(Boolean))].sort()
    expect(tokens(signOutBtn!.className)).toEqual(
      tokens(classMap.button({ variant: 'solid', color: 'primary', size: 'md', fullWidth: true })),
    )
    expect(tokens(deleteBtn!.className)).toEqual(
      tokens(classMap.button({ variant: 'solid', color: 'error', size: 'md', fullWidth: true })),
    )
    expect(signOutBtn!.className).not.toBe(deleteBtn!.className)
  })
})

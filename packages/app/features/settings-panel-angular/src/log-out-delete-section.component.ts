/**
 * LogOutDeleteSection component (React parity).
 *
 * @module
 */

import { Component, DestroyRef, ElementRef, inject, signal } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  useAuth,
  useHttpClient,
  usePlacement,
  useRouter,
  useTranslation,
} from '@molecule/app-angular'
import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Input, Modal } from '@molecule/app-ui-angular'

import { useSettingsPanelContext } from './context.js'
import type { LogOutDeleteSectionProps } from './types.js'

/**
 * LogOutDeleteSection component.
 *
 * Bottom actions section — Log out + Delete account. React's root is a
 * fragment (the `<section>` plus the delete-account modal), so those nodes
 * render in the host's place and the host itself never appears in the page.
 *
 * Owns the delete-account modal internally (the trigger lives in the
 * same section so the modal lives here too). Reads `onClose` from
 * the `<SettingsContainer>` context to dismiss the panel after either
 * action and navigates to `/login`.
 */
@Component({
  selector: 'mol-log-out-delete-section',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Alert, Button, Input, Modal],
  inputs: [
    'className',
    'onBeforeLogout',
    'onAfterLogout',
    'onBeforeDelete',
    'requireTwoFactorOnDelete',
  ],
  template: `@if (hasUser()) {
    <section [class]="cm.cn(cm.stack(3), className)">
      <button
        mol-button
        [color]="'error'"
        [fullWidth]="true"
        (click)="logout()"
        data-mol-id="user-menu-logout"
      >
        {{ t('settings.logOut', undefined, { defaultValue: 'Sign out' }) }}
      </button>
      <button
        mol-button
        [variant]="'ghost'"
        [fullWidth]="true"
        (click)="showModal.set(true)"
        data-mol-id="user-menu-delete-account"
      >
        {{ t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' }) }}
      </button>
      @if (logoutError(); as signOutError) {
        <div mol-alert [status]="'error'">{{ signOutError }}</div>
      }
      <ng-content></ng-content>
    </section>
    <mol-modal
      [open]="showModal()"
      (close)="closeDeleteModal()"
      [title]="
        t('settings.deleteAccountModal.title', undefined, { defaultValue: 'Delete Account' })
      "
    >
      <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 4))">
        {{
          t('settings.deleteAccountModal.warning', undefined, {
            defaultValue: 'This action cannot be undone. Please enter your password to confirm.',
          })
        }}
      </p>
      @if (deleteError(); as submitError) {
        <div mol-alert [status]="'error'" [className]="cm.sp('mb', 4)">{{ submitError }}</div>
      }
      <form [class]="cm.stack(4)" (submit)="deleteAccount($event)">
        <div>
          <label for="delete-pw" [class]="cm.formLabel">{{
            t('settings.deleteAccountModal.password', undefined, { defaultValue: 'Password' })
          }}</label>
          <div
            mol-input
            [id]="'delete-pw'"
            type="password"
            [required]="true"
            [value]="password()"
            (change)="password.set($any($event.target).value)"
          ></div>
        </div>
        @if (requireTwoFactorOnDelete) {
          <div>
            <label for="delete-two-factor-code" [class]="cm.formLabel">{{
              t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })
            }}</label>
            <div
              mol-input
              [id]="'delete-two-factor-code'"
              type="text"
              autocomplete="one-time-code"
              [required]="true"
              [value]="twoFactorCode()"
              (change)="twoFactorCode.set($any($event.target).value)"
              data-mol-id="delete-two-factor-code"
            ></div>
          </div>
        }
        <button mol-button type="submit" [color]="'error'" [fullWidth]="true" [loading]="loading()">
          @if (loading()) {
            {{
              t('settings.deleteAccountModal.deleting', undefined, { defaultValue: 'Deleting...' })
            }}
          } @else {
            {{ t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' }) }}
          }
        </button>
      </form>
    </mol-modal>
  }`,
})
export class LogOutDeleteSection implements LogOutDeleteSectionProps {
  /** Additional classes on the section root. */
  className?: string
  /** Runs before explicit sign-out. Reject to cancel sign-out. */
  onBeforeLogout?: () => void | Promise<void>
  /** Runs after successful explicit sign-out, before the panel closes. */
  onAfterLogout?: () => void
  /** Runs before account deletion. Reject to cancel deletion. */
  onBeforeDelete?: () => void | Promise<void>
  /**
   * Require an authentication code to delete the account. Defaults to false.
   * The application's account-deletion endpoint must enforce the code requirement.
   */
  requireTwoFactorOnDelete?: boolean = false

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  /** The binding's router (throws outside one, like react-router's useNavigate). */
  private readonly router = useRouter()

  /** The signed-in user and the auth actions. */
  private readonly auth = useAuth<UserProfile>()

  private readonly http = useHttpClient()

  /** The container's `onClose` (throws outside a `<SettingsContainer>`). */
  private readonly panel = useSettingsPanelContext()

  /** Whether the delete-account modal is open. */
  protected readonly showModal = signal(false)
  /** The delete-account password field's value. */
  protected readonly password = signal('')
  /** The optional account-deletion authentication code. */
  protected readonly twoFactorCode = signal('')
  /** Whether the delete request is running. */
  protected readonly loading = signal(false)
  /** The delete-account modal's error message. */
  protected readonly deleteError = signal('')
  /** The explicit sign-out action's error message. */
  protected readonly logoutError = signal('')

  private logoutPending = false
  private deleteGeneration = 0

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)
  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.deleteGeneration++
    })
    usePlacement(() => {
      // React's fragment (the section plus the delete-account modal) renders in
      // the host's place; the host itself leaves the page.
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /** Whether a signed-in user exists (signed-out users render nothing). */
  protected hasUser(): boolean {
    return Boolean(this.auth.user())
  }

  /** Closes the settings panel (the container context's callback). */
  private closePanel(): void {
    this.panel.onClose()
  }

  /** Signs out, closes the panel and returns to `/login` (React's `handleLogout`). */
  protected async logout(): Promise<void> {
    if (this.logoutPending) return
    this.logoutPending = true
    this.logoutError.set('')
    try {
      if (this.onBeforeLogout) await this.onBeforeLogout()
      await this.auth.logout()
    } catch (error) {
      this.logoutError.set(
        serverErrorMessage(error) ??
          this.t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' }),
      )
      return
    } finally {
      this.logoutPending = false
    }
    try {
      this.onAfterLogout?.()
    } finally {
      this.closePanel()
      this.router.navigate('/login')
    }
  }

  /** Dismisses the deletion modal and clears its one-time code. */
  protected closeDeleteModal(): void {
    this.deleteGeneration++
    this.showModal.set(false)
    this.twoFactorCode.set('')
  }

  /**
   * Deletes the account (React's `handleDelete`): submits the password,
   * signs out, closes the panel and returns to `/login`; a failure shows the
   * server's message and keeps the modal.
   * @param event - The native submit event.
   */
  protected async deleteAccount(event: Event): Promise<void> {
    event.preventDefault()
    const userId = this.auth.user()?.id
    const requireCode = this.requireTwoFactorOnDelete
    const twoFactorCode = this.twoFactorCode().trim()
    if (!userId || this.loading() || (requireCode && !twoFactorCode)) return
    const password = this.password()
    const generation = this.deleteGeneration
    const beforeDelete = this.onBeforeDelete
    this.loading.set(true)
    this.deleteError.set('')
    try {
      if (beforeDelete) {
        await beforeDelete()
        if (generation !== this.deleteGeneration || this.auth.user()?.id !== userId) return
      }
      await this.http.delete(`/api/users/${userId}`, {
        data: { password, ...(requireCode ? { twoFactorCode } : {}) },
      })
      await this.auth.logout()
      this.closePanel()
      this.router.navigate('/login')
    } catch (err) {
      if (beforeDelete && generation !== this.deleteGeneration) return
      this.deleteError.set(
        serverErrorMessage(err) ??
          this.t('settings.failedToDeleteAccount', undefined, {
            defaultValue: 'Failed to delete account.',
          }),
      )
    } finally {
      this.loading.set(false)
    }
  }
}

/**
 * LogOutDeleteSection component (React parity).
 *
 * @module
 */

import { Component, DestroyRef, effect, ElementRef, inject, signal } from '@angular/core'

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
import type { DeleteAccountInput, LogOutDeleteSectionProps } from './types.js'

export type { DeleteAccountInput } from './types.js'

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
 * action and navigates to `redirectTo` (default `'/login'`).
 */
@Component({
  selector: 'mol-log-out-delete-section',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Alert, Button, Input, Modal],
  inputs: [
    'className',
    'dataMolId',
    'onBeforeLogout',
    'onLogout',
    'onAfterLogout',
    'redirectTo',
    'showDelete',
    'onBeforeDelete',
    'onDelete',
    'onAfterDelete',
    'deletePasswordField',
    'confirmText',
    'confirmLabel',
    'confirmMismatchMessage',
    'confirmNormalizer',
    'requireTwoFactorOnDelete',
  ],
  template: `@if (hasUser()) {
    <section [class]="cm.cn(cm.stack(3), className)" [attr.data-mol-id]="dataMolId ?? null">
      <button
        mol-button
        [color]="'error'"
        [fullWidth]="true"
        (click)="logout()"
        data-mol-id="user-menu-logout"
      >
        {{ t('settings.logOut', undefined, { defaultValue: 'Sign out' }) }}
      </button>
      @if (showDelete !== false) {
        <button
          mol-button
          [variant]="'ghost'"
          [fullWidth]="true"
          (click)="showModal.set(true)"
          data-mol-id="user-menu-delete-account"
        >
          {{ t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' }) }}
        </button>
      }
      @if (logoutError(); as signOutError) {
        <div mol-alert [status]="'error'">{{ signOutError }}</div>
      }
      <ng-content></ng-content>
    </section>
    @if (showDelete !== false) {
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
        <form novalidate [class]="cm.stack(4)" (submit)="deleteAccount($event)">
          @if (confirmText) {
            <div>
              <div
                mol-input
                [id]="'delete-confirm'"
                [label]="deleteConfirmLabel()"
                type="text"
                autocomplete="off"
                [required]="true"
                [value]="confirmValue()"
                (change)="confirmValue.set($any($event.target).value)"
                data-mol-id="delete-confirm"
              ></div>
            </div>
          }
          <div>
            <div
              mol-input
              [id]="'delete-pw'"
              [label]="
                t('settings.deleteAccountModal.password', undefined, { defaultValue: 'Password' })
              "
              type="password"
              [required]="true"
              [value]="password()"
              (change)="password.set($any($event.target).value)"
            ></div>
          </div>
          @if (requireTwoFactorOnDelete) {
            <div>
              <div
                mol-input
                [id]="'delete-two-factor-code'"
                [label]="
                  t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })
                "
                type="text"
                autocomplete="one-time-code"
                [required]="true"
                [value]="twoFactorCode()"
                (change)="twoFactorCode.set($any($event.target).value)"
                data-mol-id="delete-two-factor-code"
              ></div>
            </div>
          }
          <button
            mol-button
            type="submit"
            [color]="'error'"
            [fullWidth]="true"
            [loading]="loading()"
          >
            @if (loading()) {
              {{
                t('settings.deleteAccountModal.deleting', undefined, {
                  defaultValue: 'Deleting...',
                })
              }}
            } @else {
              {{ t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' }) }}
            }
          </button>
        </form>
      </mol-modal>
    }
  }`,
})
export class LogOutDeleteSection implements LogOutDeleteSectionProps {
  /** Additional classes on the section root. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Runs before explicit sign-out. Reject to cancel sign-out. */
  onBeforeLogout?: () => void | Promise<void>
  /** Replaces the default `auth.logout()` call. */
  onLogout?: () => void | Promise<void>
  /** Awaited after an explicit sign-out succeeds, before closing the panel and navigating. */
  onAfterLogout?: () => void | Promise<void>
  /** Route navigated to after signing out or deleting the account. Defaults to `'/login'`. */
  redirectTo?: string = '/login'
  /** Show the delete-account trigger and modal. Defaults to `true`. */
  showDelete?: boolean = true
  /** Runs before account deletion. Reject to cancel deletion. */
  onBeforeDelete?: () => void | Promise<void>
  /** Replaces the default `DELETE /api/users/:id` request. */
  onDelete?: (input: DeleteAccountInput) => void | Promise<void>
  /** Awaited after account deletion and session cleanup succeed, before closing the panel and navigating. */
  onAfterDelete?: () => void | Promise<void>
  /** Field name sent for the password in the default delete payload. Defaults to `'password'`. */
  deletePasswordField?: string = 'password'
  /** Require the user to type this exact string (for example, their username) before deleting. */
  confirmText?: string
  /** Label for the typed-confirmation input when `confirmText` is set. */
  confirmLabel?: string
  /** Error shown when the typed confirmation does not match `confirmText`. */
  confirmMismatchMessage?: string
  /** Normalizer applied to both the typed input and `confirmText` before comparing. Defaults to `.trim()`. */
  confirmNormalizer?: (value: string) => string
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
  /** The typed-confirmation field's value. */
  protected readonly confirmValue = signal('')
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
  private lastUserId: string | undefined

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    this.lastUserId = this.auth.user()?.id
    effect(() => {
      const nextId = this.auth.user()?.id
      if (nextId !== this.lastUserId) {
        this.lastUserId = nextId
        this.deleteGeneration++
      }
    })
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

  /**
   * Computes the label for the typed-confirmation input.
   * @returns The label string.
   */
  protected deleteConfirmLabel(): string {
    const value = this.confirmText ?? ''
    return (
      this.confirmLabel ??
      this.t(
        'settings.deleteAccountModal.confirmLabel',
        { value },
        { defaultValue: 'Type {{value}} to confirm' },
      )
    )
  }

  /** Closes the settings panel and navigates to `redirectTo`. */
  private finish(): void {
    this.panel.onClose()
    this.router.navigate(this.redirectTo ?? '/login')
  }

  /** Signs out, awaits `onAfterLogout`, closes the panel and navigates (React's `handleLogout`). */
  protected async logout(): Promise<void> {
    if (this.logoutPending) return
    this.logoutPending = true
    this.logoutError.set('')
    let signedOut = false
    try {
      if (this.onBeforeLogout) await this.onBeforeLogout()
      if (this.onLogout) await this.onLogout()
      else await this.auth.logout()
      signedOut = true
    } catch (error) {
      this.logoutError.set(
        serverErrorMessage(error) ??
          this.t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' }),
      )
    }
    if (!signedOut) {
      this.logoutPending = false
      return
    }
    try {
      if (this.onAfterLogout) await this.onAfterLogout()
    } finally {
      this.logoutPending = false
      this.finish()
    }
  }

  /** Dismisses the deletion modal and clears confirmation, code, and error state. */
  protected closeDeleteModal(): void {
    this.deleteGeneration++
    this.showModal.set(false)
    this.confirmValue.set('')
    this.twoFactorCode.set('')
    this.deleteError.set('')
  }

  /**
   * Deletes the account (React's `handleDelete`): validates optional typed
   * confirmation, submits the password (via `onDelete` or `DELETE /api/users/:id`),
   * signs out, awaits `onAfterDelete`, closes the panel and navigates.
   * @param event - The native submit event.
   */
  protected async deleteAccount(event: Event): Promise<void> {
    event.preventDefault()
    const userId = this.auth.user()?.id
    if (!userId || this.loading()) return
    if (this.confirmText) {
      const normalize = this.confirmNormalizer ?? ((value: string) => value.trim())
      if (normalize(this.confirmValue()) !== normalize(this.confirmText)) {
        this.deleteError.set(
          this.confirmMismatchMessage ??
            this.t(
              'settings.deleteAccountModal.confirmMismatch',
              { value: this.confirmText },
              { defaultValue: 'Confirmation text does not match.' },
            ),
        )
        return
      }
    }
    const password = this.password()
    if (!password) {
      this.deleteError.set(
        this.t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    const requireCode = Boolean(this.requireTwoFactorOnDelete)
    const twoFactorCode = this.twoFactorCode().trim()
    if (requireCode && !twoFactorCode) {
      this.deleteError.set(
        this.t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    const confirmation = this.confirmValue()
    const generation = this.deleteGeneration
    const beforeDelete = this.onBeforeDelete
    const passwordField = this.deletePasswordField ?? 'password'
    this.loading.set(true)
    this.deleteError.set('')
    let deleted = false
    try {
      if (beforeDelete) {
        await beforeDelete()
        if (generation !== this.deleteGeneration || this.auth.user()?.id !== userId) return
      }
      if (this.onDelete) {
        await this.onDelete({
          userId,
          password,
          ...(requireCode ? { twoFactorCode } : {}),
          ...(this.confirmText ? { confirmation } : {}),
        })
      } else {
        await this.http.delete(`/api/users/${userId}`, {
          data: {
            [passwordField]: password,
            ...(requireCode ? { twoFactorCode } : {}),
          },
        })
      }
      if (this.onLogout) await this.onLogout()
      else await this.auth.logout()
      deleted = true
    } catch (err) {
      if (generation !== this.deleteGeneration) return
      this.deleteError.set(
        serverErrorMessage(err) ??
          this.t('settings.failedToDeleteAccount', undefined, {
            defaultValue: 'Failed to delete account.',
          }),
      )
    } finally {
      this.loading.set(false)
    }
    if (!deleted) return
    this.showModal.set(false)
    this.confirmValue.set('')
    this.password.set('')
    this.twoFactorCode.set('')
    try {
      if (this.onAfterDelete) await this.onAfterDelete()
    } finally {
      this.finish()
    }
  }
}

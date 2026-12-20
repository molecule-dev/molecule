/**
 * AuthSection component (React parity).
 *
 * @module
 */

import {
  Component,
  computed,
  DestroyRef,
  ElementRef,
  EventEmitter,
  inject,
  // The UI kit's text field is `Input` here, so the decorator takes another name.
  Input as InputProperty,
  type OnInit,
  Output,
  signal,
} from '@angular/core'
import { DomSanitizer, type SafeUrl } from '@angular/platform-browser'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  useAuth,
  useChangePassword,
  useHttpClient,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Checkbox, Flex, Input, Modal } from '@molecule/app-ui-angular'

import { buildQrSvgDataUrl, isOtpAuthUrl } from './qr.js'
import { SettingsSection } from './settings-section.component.js'
import type {
  AuthSectionProps,
  ChangePasswordInput,
  TwoFactorResult,
  TwoFactorSetup,
} from './types.js'

export type { ChangePasswordInput, TwoFactorResult, TwoFactorSetup } from './types.js'

/**
 * Downloads plain text to the user's device when running in a browser DOM.
 * @param filename - Suggested filename for the downloaded text file.
 * @param content - UTF-8 text content to download.
 */
function triggerTextDownload(filename: string, content: string): void {
  const dom = (
    globalThis as {
      document?: {
        createElement: (tag: string) => { href: string; download: string; click: () => void }
      }
    }
  ).document
  if (!dom || typeof URL === 'undefined' || !URL.createObjectURL) return
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const a = dom.createElement('a')
    a.href = url
    a.download = filename
    a.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * AuthSection component.
 *
 * Authentication section — change password (modal) + two-factor (TOTP) setup.
 * React's root is a fragment (the `<section>` plus two modals) or nothing at
 * all for an OAuth-only user (React's `return null`); those nodes render in the
 * host's place and the host itself never appears in the page.
 *
 * Two-factor uses the real enrollment flow against the user resource's
 * `POST /users/:id/verify-two-factor` endpoint (`@molecule/api-two-factor`):
 * - Enable → `{action:'setup'}` returns a QR code + secret to scan into an
 *   authenticator app → user enters the 6-digit code → `{action:'enable', token}`.
 * - Disable → user enters a current code → `{action:'disable', token}`.
 * The current status is read from `/users/me`. (This replaces the previous
 * boolean toggle, which PATCHed `twoFactorEnabled` — a field the update
 * handler deliberately ignores — so it never actually enrolled 2FA.)
 *
 * Auto-hides for OAuth-only users (`user.oauthServer` truthy) since
 * password / 2FA wouldn't apply. Pass `[twoFactor]="false"` when the app's API
 * has no two-factor provider: it then serves no `verify-two-factor` route, so
 * the section shows only the password change and reads no 2FA status.
 *
 * `useChangePassword`'s state is a live getter over a plain object (the
 * Angular binding's `usePromise` port), so the pending/error reads are
 * mediated by a version signal the handlers bump at React's re-render points.
 */
@Component({
  selector: 'mol-auth-section',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Alert, Button, Checkbox, Flex, Input, Modal, SettingsSection],
  inputs: [
    'className',
    'dataMolId',
    'variant',
    'collapsible',
    'defaultOpen',
    'open',
    'onOpenChange',
    'summary',
    'twoFactorEnabled',
    'requirePasswordForTwoFactor',
    'requirePasswordForTwoFactorEnable',
    'requirePasswordForTwoFactorDisable',
    'requirePasswordForTwoFactorRegenerate',
    'requirePasswordForTwoFactorSetup',
    'allowRegenerateRecoveryCodes',
    'autoSubmitTwoFactorCode',
    'minPasswordLength',
    'requireRecoveryAck',
    'recoveryCodesFilename',
    'requireTwoFactorOnPasswordChange',
    'onChangePassword',
    'onTwoFactorSetup',
    'onTwoFactorEnable',
    'onTwoFactorDisable',
    'onTwoFactorRegenerate',
    'onTwoFactorEnabled',
    'onTwoFactorRegenerated',
  ],
  outputs: ['openChange'],
  // prettier-ignore
  template: `@if (showSection()) {<section
      mol-settings-section
      [title]="t('settings.authentication', undefined, { defaultValue: 'Authentication' })"
      [className]="className"
      [dataMolId]="dataMolId"
      [variant]="variant"
      [collapsible]="collapsible"
      [defaultOpen]="defaultOpen"
      [open]="open"
      [onOpenChange]="forwardOpenChange"
      [summary]="autoSummary()"
    >
      <div [class]="cm.stack(3)">
        <button
          mol-button
          [variant]="'outline'"
          [size]="'sm'"
          (click)="showPasswordModal.set(true)"
        >
          {{ t('settings.changePassword', undefined, { defaultValue: 'Change password' }) }}
        </button>
        @if (showTwoFactor()) {
        <div [class]="cm.stack(2)">
          <div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'">
            <span [class]="cm.textSize('sm')">{{ t('settings.twoFactor', undefined, { defaultValue: 'Two-factor authentication' }) }}</span>
            @if (isTwoFactorEnabled()) {
              <span [class]="cm.cn(cm.textSize('xs'), cm.textSubtle, cm.shrink0)">{{ t('settings.twoFactorOn', undefined, { defaultValue: 'On' }) }}</span>
            }
          </div>
          <div mol-flex [align]="'center'" [wrap]="'wrap'" [gap]="'sm'">
            @if (isTwoFactorEnabled()) {
              @if (showRegenerateRecoveryCodes()) {
                <button
                  mol-button
                  [variant]="'outline'"
                  [size]="'sm'"
                  (click)="openRegenerateTf()"
                  data-mol-id="two-factor-regenerate"
                >
                  {{ t('settings.twoFactorRegenerate', undefined, { defaultValue: 'Regenerate' }) }}
                </button>
              }
              <button
                mol-button
                [variant]="'outline'"
                [size]="'sm'"
                (click)="openDisableTf()"
                data-mol-id="two-factor-disable"
              >
                {{ t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' }) }}
              </button>
            } @else {
              <button
                mol-button
                [variant]="'outline'"
                [size]="'sm'"
                (click)="startEnable()"
                data-mol-id="two-factor-enable"
              >
                {{ t('settings.twoFactorEnable', undefined, { defaultValue: 'Enable' }) }}
              </button>
            }
          </div>
        </div>
        }
      </div>
      <ng-content></ng-content>
    </section>
    <mol-modal
      [open]="showPasswordModal()"
      (close)="closePasswordModal()"
      [title]="
        t('settings.changePasswordModal.title', undefined, { defaultValue: 'Change Password' })
      "
    >
      @if (passwordErrorMessage(); as changeError) {
        <div mol-alert [status]="'error'" [className]="cm.sp('mb', 4)">{{ changeError }}</div>
      }
      <form novalidate [class]="cm.stack(4)" (submit)="submitPassword($event)">
        <div>
          <div
            mol-input
            [id]="'current-pw'"
            [label]="
              t('settings.changePasswordModal.currentPassword', undefined, {
                defaultValue: 'Current Password',
              })
            "
            type="password"
            autocomplete="current-password"
            [required]="true"
            [value]="currentPassword()"
            (change)="currentPassword.set($any($event.target).value)"
          ></div>
        </div>
        <div>
          <div
            mol-input
            [id]="'new-pw'"
            [label]="
              t('settings.changePasswordModal.newPassword', undefined, {
                defaultValue: 'New Password',
              })
            "
            type="password"
            autocomplete="new-password"
            [required]="true"
            [value]="newPassword()"
            (change)="newPassword.set($any($event.target).value)"
          ></div>
        </div>
        @if (needsTwoFactorOnPasswordChange()) {
          <div>
            <div
              mol-input
              [id]="'password-two-factor-code'"
              [label]="t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })"
              type="text"
              autocomplete="one-time-code"
              [required]="true"
              [value]="pwTwoFactorCode()"
              (change)="pwTwoFactorCode.set($any($event.target).value)"
              data-mol-id="password-two-factor-code"
            ></div>
          </div>
        }
        <button mol-button type="submit" [fullWidth]="true" [loading]="passwordBusy()">
          @if (passwordBusy()) {
            {{
              t('settings.changePasswordModal.changing', undefined, { defaultValue: 'Changing...' })
            }}
          } @else {
            {{ t('settings.changePassword', undefined, { defaultValue: 'Change password' }) }}
          }
        </button>
      </form>
    </mol-modal>
    @if (showTwoFactor()) {
    <mol-modal [open]="tfModal() !== null" (close)="closeTf()" [title]="tfTitle()">
      @if (tfError(); as tfFailure) {
        <div mol-alert [status]="'error'" [className]="cm.sp('mb', 4)">{{ tfFailure }}</div>
      }
      @if (tfModal() === 'enable' && needPasswordOnSetup() && !tfSetup()) {
        <form novalidate [class]="cm.stack(4)" (submit)="submitSetupPassword($event)">
          <div>
            <div
              mol-input
              [id]="'tf-setup-password'"
              [label]="t('settings.twoFactorPassword', undefined, { defaultValue: 'Current password' })"
              type="password"
              autocomplete="current-password"
              [required]="true"
              [value]="tfPassword()"
              (change)="tfPassword.set($any($event.target).value)"
              data-mol-id="two-factor-setup-password"
            ></div>
          </div>
          <button mol-button type="submit" [fullWidth]="true" [loading]="tfLoading()">
            {{ t('settings.continue', undefined, { defaultValue: 'Continue' }) }}
          </button>
        </form>
      }
      @if (tfModal() === 'enable' && (qrSrc() || tfSetup()?.secret)) {
        <div [class]="cm.cn(cm.stack(3), cm.sp('mb', 4))">
          <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted)">
            {{
              t('settings.twoFactorScan', undefined, {
                defaultValue:
                  'Scan this QR code with your authenticator app, then enter the 6-digit code.',
              })
            }}
          </p>
          @if (qrSrc(); as src) {
            @if (otpAuthHref(); as href) {
              <a
                [href]="href"
                [attr.aria-label]="
                  t('settings.twoFactorOpenAuthenticator', undefined, {
                    defaultValue: 'Open in authenticator app',
                  })
                "
                data-mol-id="two-factor-qr-link"
              >
                <img
                  [src]="src"
                  [attr.alt]="
                    t('settings.twoFactorQrAlt', undefined, { defaultValue: 'Two-factor QR code' })
                  "
                  [class]="cm.cn(cm.mxAuto, cm.maxW('xs'))"
                />
              </a>
            } @else {
              <img
                [src]="src"
                [attr.alt]="
                  t('settings.twoFactorQrAlt', undefined, { defaultValue: 'Two-factor QR code' })
                "
                [class]="cm.cn(cm.mxAuto, cm.maxW('xs'))"
              />
            }
          }
          @if (tfSetup()?.secret) {
            <p [class]="cm.cn(cm.textSize('xs'), cm.textSubtle, cm.settingsPanelTwoFactorSecret)">
              {{ tfSetup()?.secret }}
            </p>
          }
        </div>
      }
      @if (tfModal() === 'recovery') {
        <div [class]="cm.stack(4)">
          <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted)">
            {{ t('settings.twoFactorRecoveryCodes', undefined, {
              defaultValue: 'Save these recovery codes somewhere safe. Each code can be used once.',
            }) }}
          </p>
          <ul role="list" [class]="cm.stack(1)">
            @for (code of tfRecoveryCodes(); track $index) {
              <li><code [class]="cm.textSize('sm')">{{ code }}</code></li>
            }
          </ul>
          <div mol-flex [align]="'center'" [gap]="'sm'" [wrap]="'wrap'">
            <button
              mol-button
              type="button"
              [variant]="'outline'"
              [size]="'sm'"
              data-mol-id="two-factor-recovery-copy"
              (click)="copyRecoveryCodes()"
            >
              @if (recoveryCopied()) {
                {{ t('settings.copied', undefined, { defaultValue: 'Copied' }) }}
              } @else {
                {{ t('settings.copyCodes', undefined, { defaultValue: 'Copy codes' }) }}
              }
            </button>
            <button
              mol-button
              type="button"
              [variant]="'outline'"
              [size]="'sm'"
              data-mol-id="two-factor-recovery-download"
              (click)="downloadRecoveryCodes()"
            >
              {{ t('settings.downloadCodes', undefined, { defaultValue: 'Download' }) }}
            </button>
          </div>
          @if (requireRecoveryAck) {
            <div
              mol-checkbox
              [id]="'two-factor-recovery-ack'"
              [checked]="recoveryAcked()"
              (checkedChange)="onRecoveryAckChange($event)"
              [label]="t('settings.twoFactorRecoveryAck', undefined, { defaultValue: 'I have saved these recovery codes in a safe place' })"
              data-mol-id="two-factor-recovery-ack"
            ></div>
            @if (recoveryAckError()) {
              <p
                role="alert"
                [class]="cm.cn(cm.textSize('xs'), cm.textError)"
                data-mol-id="two-factor-recovery-ack-error"
              >
                {{
                  t('settings.twoFactorRecoveryAckRequired', undefined, {
                    defaultValue:
                      'Please confirm that you have saved your recovery codes before closing.',
                  })
                }}
              </p>
            }
          }
          <button mol-button type="button" [fullWidth]="true" (click)="closeTf()" data-mol-id="two-factor-recovery-done">
            {{ t('settings.done', undefined, { defaultValue: 'Done' }) }}
          </button>
        </div>
      } @else if (tfModal() === 'disable' || tfModal() === 'regenerate' || (tfModal() === 'enable' && tfSetup())) {
        <form novalidate [class]="cm.stack(4)" (submit)="submitTfForm($event)">
          <div>
            <div
              mol-input
              [id]="'tf-token'"
              [label]="t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })"
              type="text"
              autocomplete="one-time-code"
              [required]="true"
              [value]="tfToken()"
              (change)="onTfTokenChange($event)"
            ></div>
          </div>
          @if (needPasswordForActiveModal()) {
            <div>
              <div
                mol-input
                [id]="'tf-password'"
                [label]="
                  t('settings.twoFactorPassword', undefined, { defaultValue: 'Current password' })
                "
                type="password"
                autocomplete="current-password"
                [required]="true"
                [value]="tfPassword()"
                (change)="tfPassword.set($any($event.target).value)"
                data-mol-id="two-factor-password"
              ></div>
            </div>
          }
          <button
            mol-button
            type="submit"
            [color]="tfModal() === 'disable' ? 'error' : 'primary'"
            [fullWidth]="true"
            [loading]="tfLoading()"
          >
            @if (tfModal() === 'disable') {
              {{ t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' }) }}
            } @else if (tfModal() === 'regenerate') {
              {{ t('settings.twoFactorRegenerate', undefined, { defaultValue: 'Regenerate' }) }}
            } @else {
              {{ t('settings.twoFactorVerify', undefined, { defaultValue: 'Verify & enable' }) }}
            }
          </button>
        </form>
      }
    </mol-modal>}}`,
})
export class AuthSection implements OnInit, AuthSectionProps {
  /** Additional classes on the section root. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain'
  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  collapsible?: boolean
  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  defaultOpen?: boolean
  /** Controlled expanded state when `collapsible` is `true`. */
  open?: boolean
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
  /** Emits whenever the user toggles a collapsible section. */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** Forwards section toggle notifications to both callback input and Angular output. */
  protected readonly forwardOpenChange = (next: boolean): void => {
    this.onOpenChange?.(next)
    this.openChange.emit(next)
  }

  /**
   * Resolves the collapsed summary (explicit `summary` or two-factor on/off summary).
   * @returns Summary string, or `undefined` when two-factor is hidden.
   */
  protected autoSummary(): string | undefined {
    if (this.summary !== undefined) return this.summary
    if (!this.showTwoFactor()) return undefined
    return this.isTwoFactorEnabled()
      ? this.t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
      : this.t('status.off', undefined, { defaultValue: 'Off' })
  }
  /**
   * Require the current password alongside the authenticator code on enable or
   * disable. Defaults to false (so enable does not ask for the password twice
   * when setup already verified it). Override per action with
   * `requirePasswordForTwoFactorEnable` / `requirePasswordForTwoFactorDisable` /
   * `requirePasswordForTwoFactorRegenerate`.
   */
  requirePasswordForTwoFactor?: boolean = false
  /**
   * Require the current password alongside the authenticator code when enabling
   * two-factor authentication. Defaults to `requirePasswordForTwoFactor` (`false`).
   */
  requirePasswordForTwoFactorEnable?: boolean
  /**
   * Require the current password alongside the authenticator code when disabling
   * two-factor authentication. Defaults to `true` (matching `@molecule/api-resource-user`).
   */
  requirePasswordForTwoFactorDisable?: boolean
  /**
   * Require the current password alongside the authenticator code when regenerating
   * recovery codes. Defaults to `requirePasswordForTwoFactorDisable` (`true`).
   */
  requirePasswordForTwoFactorRegenerate?: boolean
  /**
   * Require the current password before initiating two-factor setup.
   * Defaults to `true` (matching `@molecule/api-resource-user`).
   */
  requirePasswordForTwoFactorSetup?: boolean = true
  /**
   * Show a button to regenerate single-use recovery codes when two-factor
   * authentication is enabled (`{ action: 'regenerate', token, password? }`).
   * Defaults to `true` when `onTwoFactorRegenerate` is provided, otherwise `false`.
   */
  allowRegenerateRecoveryCodes?: boolean
  /**
   * Automatically submit the two-factor enable or disable form as soon as a
   * 6-digit numeric code is entered (and the password is filled when required).
   * Defaults to false.
   */
  autoSubmitTwoFactorCode?: boolean = false
  /**
   * Minimum length required for a new password in the Change Password modal.
   * When set, shorter passwords fail inline before submitting.
   */
  minPasswordLength?: number
  /** Require checking an acknowledgment checkbox before closing the recovery-codes modal. */
  requireRecoveryAck?: boolean = false
  /** Filename used when downloading recovery codes. Defaults to `'recovery-codes.txt'`. */
  recoveryCodesFilename?: string = 'recovery-codes.txt'
  /** Require a two-factor code when changing password. Defaults to false. */
  requireTwoFactorOnPasswordChange?: boolean | 'when-enabled' = false
  /** Custom password-change handler replacing `useChangePassword().changePassword`. */
  onChangePassword?: (input: ChangePasswordInput) => void | Promise<void>
  /** Custom two-factor setup handler replacing `POST /api/users/:id/verify-two-factor { action: 'setup' }`. */
  onTwoFactorSetup?: (input: { password?: string }) => Promise<TwoFactorSetup>
  /** Custom two-factor enable handler replacing `POST /api/users/:id/verify-two-factor { action: 'enable' }`. */
  onTwoFactorEnable?: (input: {
    token: string
    password?: string
  }) => Promise<TwoFactorResult | void>
  /** Custom two-factor disable handler replacing `POST /api/users/:id/verify-two-factor { action: 'disable' }`. */
  onTwoFactorDisable?: (input: { token: string; password?: string }) => Promise<void>
  /** Custom recovery-code regeneration handler replacing `POST /api/users/:id/verify-two-factor { action: 'regenerate' }`. */
  onTwoFactorRegenerate?: (input: {
    token: string
    password?: string
  }) => Promise<TwoFactorResult | void>
  /** Called with the response body after two-factor authentication is enabled. */
  onTwoFactorEnabled?: (result: unknown) => void
  /** Receives the server's response body after successful recovery-code regeneration. */
  onTwoFactorRegenerated?: (result: unknown) => void

  private readonly controlledTwoFactorEnabled = signal<boolean | undefined>(undefined)

  /** Optional controlled two-factor status; when omitted, reads `GET /api/users/me`. */
  get twoFactorEnabled(): boolean | undefined {
    return this.controlledTwoFactorEnabled()
  }

  /**
   * Sets the controlled two-factor status.
   * @param value - Controlled status, or undefined to read from `/api/users/me`.
   */
  set twoFactorEnabled(value: boolean | undefined) {
    this.controlledTwoFactorEnabled.set(value)
  }

  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true.
   */
  @InputProperty() set twoFactor(value: boolean) {
    this.showTwoFactor.set(value)
  }

  /** The `twoFactor` input, as a signal the template reads. */
  protected readonly showTwoFactor = signal(true)

  /** The signed-in user (React's `useAuth().user`). */
  protected readonly auth = useAuth<UserProfile>()

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  private readonly http = useHttpClient()

  /** The change-password flow's live state and action. */
  private readonly pw = useChangePassword()

  /** Whether the change-password modal is open. */
  protected readonly showPasswordModal = signal(false)
  /** The current-password field's value. */
  protected readonly currentPassword = signal('')
  /** The new-password field's value. */
  protected readonly newPassword = signal('')
  /** The optional two-factor code for changing password. */
  protected readonly pwTwoFactorCode = signal('')
  /** Whether a custom/2FA password change request is running. */
  protected readonly pwPending = signal(false)
  /** Error surfaced by a custom/2FA password change request. */
  protected readonly pwCustomError = signal('')

  /** Whether two-factor is enabled (read from `/users/me`). */
  private readonly fetchedTwoFactorEnabled = signal(false)
  /** Effective two-factor status (controlled prop wins over fetched status). */
  protected readonly isTwoFactorEnabled = computed(() => {
    const controlled = this.controlledTwoFactorEnabled()
    return controlled !== undefined ? controlled : this.fetchedTwoFactorEnabled()
  })
  /** The open two-factor modal and its current step. */
  protected readonly tfModal = signal<null | 'enable' | 'disable' | 'regenerate' | 'recovery'>(null)
  /** The enrollment setup data (QR image + secret). */
  protected readonly tfSetup = signal<TwoFactorSetup | null>(null)
  /** The two-factor code field's value. */
  protected readonly tfToken = signal('')
  /** The optional current password for a two-factor change. */
  protected readonly tfPassword = signal('')
  /** The one-time recovery codes returned after enabling two-factor. */
  protected readonly tfRecoveryCodes = signal<string[]>([])
  /** Whether the user acknowledged saving recovery codes. */
  protected readonly recoveryAcked = signal(false)
  /** Whether a blocked close attempt showed the acknowledgment error. */
  protected readonly recoveryAckError = signal(false)
  /** Whether recovery codes were copied to clipboard. */
  protected readonly recoveryCopied = signal(false)
  /** Whether a two-factor request is running. */
  protected readonly tfLoading = signal(false)
  /** The two-factor modal's error message. */
  protected readonly tfError = signal('')

  /** React's re-render points for `useChangePassword`'s plain state object. */
  private readonly pwVersion = signal(0)

  /** The change-password flow's pending state (version-mediated). */
  protected readonly pwStatus = computed(() => {
    void this.pwVersion()
    return this.pw.status
  })

  /** The change-password flow's error (version-mediated). */
  protected readonly pwError = computed((): string | null => {
    void this.pwVersion()
    const error = this.pw.error
    if (!error) return null
    return (
      error.message ||
      this.t('settings.changePasswordModal.error', undefined, {
        defaultValue: 'Failed to change password.',
      })
    )
  })

  /** Combined error text for the change-password modal. */
  protected readonly passwordErrorMessage = computed((): string | null => {
    const custom = this.pwCustomError()
    return custom || this.pwError()
  })

  /** Combined loading state for the change-password modal. */
  protected readonly passwordBusy = computed(
    () => this.pwPending() || this.pwStatus() === 'pending',
  )

  private readonly twoFactorRead = { cancelled: false }
  private lastAutoSubmittedToken = ''

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)
  private readonly sanitizer: DomSanitizer = inject(DomSanitizer)

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** Trusted QR image source: server-supplied URL or locally encoded SVG data URL. */
  protected readonly qrSrc = computed<string | SafeUrl | null>(() => {
    const setup = this.tfSetup()
    if (setup?.QRImageUrl) return setup.QRImageUrl
    if (setup?.keyUrl) {
      const dataUrl = buildQrSvgDataUrl(setup.keyUrl)
      return dataUrl ? this.sanitizer.bypassSecurityTrustUrl(dataUrl) : null
    }
    return null
  })

  /** Trusted `otpauth://` deep link for opening the TOTP secret in an authenticator app. */
  protected readonly otpAuthHref = computed<SafeUrl | null>(() => {
    const keyUrl = this.tfSetup()?.keyUrl
    if (!isOtpAuthUrl(keyUrl)) return null
    return this.sanitizer.bypassSecurityTrustUrl(keyUrl.trim())
  })

  /**
   * Whether initiating two-factor setup requires the current password.
   * @returns True when password is required on setup (default true).
   */
  protected needPasswordOnSetup(): boolean {
    return this.requirePasswordForTwoFactorSetup ?? true
  }

  /**
   * Whether enabling two-factor requires the current password.
   * @returns True when password is required on enable.
   */
  protected needPasswordOnEnable(): boolean {
    return this.requirePasswordForTwoFactorEnable ?? Boolean(this.requirePasswordForTwoFactor)
  }

  /**
   * Whether disabling two-factor requires the current password.
   * @returns True when password is required on disable (default true).
   */
  protected needPasswordOnDisable(): boolean {
    return this.requirePasswordForTwoFactorDisable ?? true
  }

  /**
   * Whether regenerating recovery codes requires the current password.
   * @returns True when password is required on regenerate.
   */
  protected needPasswordOnRegenerate(): boolean {
    return this.requirePasswordForTwoFactorRegenerate ?? this.needPasswordOnDisable()
  }

  /**
   * Whether the recovery-code Regenerate button should render alongside Disable.
   * @returns True when `allowRegenerateRecoveryCodes` is true or `onTwoFactorRegenerate` is provided.
   */
  protected showRegenerateRecoveryCodes(): boolean {
    return this.allowRegenerateRecoveryCodes ?? Boolean(this.onTwoFactorRegenerate)
  }

  /**
   * Whether the currently open two-factor modal requires the current password.
   * @returns True when the active enable/disable/regenerate modal requires password.
   */
  protected needPasswordForActiveModal(): boolean {
    const modal = this.tfModal()
    return modal === 'disable'
      ? this.needPasswordOnDisable()
      : modal === 'regenerate'
        ? this.needPasswordOnRegenerate()
        : this.needPasswordOnEnable()
  }

  /**
   * Whether the section should render (authenticated, non-OAuth user).
   * @returns True when a signed-in password user is present.
   */
  protected showSection(): boolean {
    const u = this.auth.user()
    return Boolean(u) && !u?.oauthServer
  }

  /**
   * Whether the change-password modal requires a two-factor code.
   * @returns True when a two-factor code input must be shown and submitted.
   */
  protected needsTwoFactorOnPasswordChange(): boolean {
    return (
      this.requireTwoFactorOnPasswordChange === true ||
      (this.requireTwoFactorOnPasswordChange === 'when-enabled' && this.isTwoFactorEnabled())
    )
  }

  /**
   * The two-factor modal's title (React's ternary).
   * @returns The title text.
   */
  protected tfTitle(): string {
    const modal = this.tfModal()
    if (modal === 'recovery') {
      return this.t('settings.twoFactorRecoveryCodesTitle', undefined, {
        defaultValue: 'Recovery codes',
      })
    }
    if (modal === 'regenerate') {
      return this.t('settings.twoFactorRegenerateTitle', undefined, {
        defaultValue: 'Regenerate recovery codes',
      })
    }
    return modal === 'disable'
      ? this.t('settings.twoFactorDisableTitle', undefined, {
          defaultValue: 'Disable two-factor authentication',
        })
      : this.t('settings.twoFactorEnableTitle', undefined, {
          defaultValue: 'Enable two-factor authentication',
        })
  }

  /** Places the section's content in the host's position and drops a late status read. */
  constructor() {
    usePlacement(() => {
      // React's fragment (the section plus two modals) or nothing: the whole
      // template renders in the host's place and the host leaves the page.
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
    const read = this.twoFactorRead
    inject(DestroyRef).onDestroy(() => {
      read.cancelled = true
    })
  }

  /**
   * Reads the persisted 2FA status from `/users/me` on mount (React's mount
   * effect), once the inputs are set; status read is best-effort and defaults
   * to disabled. A result that lands after unmount is dropped like React's
   * cancelled one. Without the two-factor row (or with a controlled
   * `twoFactorEnabled` input) there is nothing to read.
   */
  ngOnInit(): void {
    const user = this.auth.user()
    if (
      !this.showTwoFactor() ||
      this.controlledTwoFactorEnabled() !== undefined ||
      !user?.id ||
      user.oauthServer
    ) {
      return
    }
    const read = this.twoFactorRead
    void this.http
      .get<{ props?: { twoFactorEnabled?: boolean }; twoFactorEnabled?: boolean }>('/api/users/me')
      .then((res) => {
        if (read.cancelled) return
        const body = (res as { data?: Record<string, unknown> }).data ?? res
        const u = ((body as { props?: Record<string, unknown> }).props ?? body) as {
          twoFactorEnabled?: boolean
        }
        this.fetchedTwoFactorEnabled.set(Boolean(u?.twoFactorEnabled))
      })
      .catch((_error) => {
        /* status read is best-effort; defaults to disabled */
      })
  }

  /**
   * Closes the change-password modal (React's `onClose`): hides it and
   * returns the change-password flow to idle.
   */
  protected closePasswordModal(): void {
    this.showPasswordModal.set(false)
    this.pwTwoFactorCode.set('')
    this.pwCustomError.set('')
    this.pw.reset?.()
    this.pwVersion.update((version) => version + 1)
  }

  /**
   * Opens the regenerate-recovery-codes modal (React's regenerate button handler).
   */
  protected openRegenerateTf(): void {
    if (this.tfLoading()) return
    this.tfError.set('')
    this.tfToken.set('')
    this.tfPassword.set('')
    this.lastAutoSubmittedToken = ''
    this.tfModal.set('regenerate')
  }

  /**
   * Opens the disable-two-factor modal (React's disable button handler).
   */
  protected openDisableTf(): void {
    if (this.tfLoading()) return
    this.tfError.set('')
    this.tfToken.set('')
    this.tfPassword.set('')
    this.lastAutoSubmittedToken = ''
    this.tfModal.set('disable')
  }

  /**
   * Requests two-factor setup data via `onTwoFactorSetup` or the default endpoint.
   * @param password - Optional current password when setup is password-gated.
   */
  private async requestSetup(password?: string): Promise<void> {
    const userId = this.auth.user()?.id
    if (!userId) return
    this.tfError.set('')
    this.tfLoading.set(true)
    try {
      let data: TwoFactorSetup
      if (this.onTwoFactorSetup) {
        data = await this.onTwoFactorSetup(password ? { password } : {})
      } else {
        const res = await this.http.post<TwoFactorSetup>(`/api/users/${userId}/verify-two-factor`, {
          action: 'setup',
          ...(password ? { password } : {}),
        })
        data = ((res as { data?: TwoFactorSetup }).data ?? res) as TwoFactorSetup
      }
      this.tfSetup.set(data)
    } catch (err) {
      this.tfError.set(
        serverErrorMessage(err) ??
          this.t('settings.twoFactorUnavailable', undefined, {
            defaultValue: 'Two-factor authentication is not available for this app.',
          }),
      )
    } finally {
      this.tfLoading.set(false)
    }
  }

  /**
   * Starts the two-factor enrollment (React's `startEnable`): opens the enable
   * modal and fetches the QR setup (or waits for the setup password when
   * `requirePasswordForTwoFactorSetup` is enabled).
   */
  protected async startEnable(): Promise<void> {
    const userId = this.auth.user()?.id
    if (!userId || this.tfLoading()) return
    this.tfError.set('')
    this.tfSetup.set(null)
    this.tfToken.set('')
    this.tfPassword.set('')
    this.lastAutoSubmittedToken = ''
    this.tfModal.set('enable')
    if (this.needPasswordOnSetup()) return
    await this.requestSetup()
  }

  /**
   * Submits the password-gated two-factor setup form.
   * @param event - The native submit event.
   */
  protected submitSetupPassword(event: Event): void {
    event.preventDefault()
    if (this.tfLoading()) return
    if (!this.tfPassword()) {
      this.tfError.set(
        this.t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    void this.requestSetup(this.tfPassword())
  }

  /**
   * Handles edits to the two-factor code input and auto-submits 6-digit codes when enabled.
   * @param event - The native input event re-emitted by the UI Input.
   */
  protected onTfTokenChange(event: Event): void {
    const target = event.target as { value?: unknown } | null
    const next = target && typeof target.value === 'string' ? target.value : ''
    this.tfToken.set(next)
    const trimmed = next.trim()
    if (!/^\d{6}$/.test(trimmed)) {
      this.lastAutoSubmittedToken = ''
      return
    }
    const modal = this.tfModal()
    if (
      this.autoSubmitTwoFactorCode &&
      !this.tfLoading() &&
      (!this.needPasswordForActiveModal() || this.tfPassword().length > 0) &&
      this.lastAutoSubmittedToken !== trimmed &&
      (modal === 'enable' || modal === 'disable' || modal === 'regenerate')
    ) {
      this.lastAutoSubmittedToken = trimmed
      void this.submitTf(modal, trimmed)
    }
  }

  /**
   * Submits the two-factor code (React's `submitTf`).
   * @param action - Whether the code enables, disables, or regenerates recovery codes.
   * @param tokenOverride - Optional token value (used by auto-submit before state settles).
   */
  private async submitTf(
    action: 'enable' | 'disable' | 'regenerate',
    tokenOverride?: string,
  ): Promise<void> {
    const userId = this.auth.user()?.id
    const needPassword =
      action === 'disable'
        ? this.needPasswordOnDisable()
        : action === 'regenerate'
          ? this.needPasswordOnRegenerate()
          : this.needPasswordOnEnable()
    const token = (tokenOverride ?? this.tfToken()).trim()
    const password = this.tfPassword()
    if (!userId || this.tfLoading()) return
    if (!token) {
      this.tfError.set(
        this.t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    if (needPassword && !password) {
      this.tfError.set(
        this.t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    this.tfError.set('')
    this.tfLoading.set(true)
    let result: TwoFactorResult | undefined
    try {
      if (action === 'enable' && this.onTwoFactorEnable) {
        result =
          (await this.onTwoFactorEnable({
            token,
            ...(needPassword ? { password } : {}),
          })) ?? undefined
      } else if (action === 'disable' && this.onTwoFactorDisable) {
        await this.onTwoFactorDisable({
          token,
          ...(needPassword ? { password } : {}),
        })
      } else if (action === 'regenerate' && this.onTwoFactorRegenerate) {
        result =
          (await this.onTwoFactorRegenerate({
            token,
            ...(needPassword ? { password } : {}),
          })) ?? undefined
      } else {
        const response = await this.http.post<TwoFactorResult>(
          `/api/users/${userId}/verify-two-factor`,
          {
            action,
            token,
            ...(needPassword ? { password } : {}),
          },
        )
        result = response && 'data' in response ? response.data : response
      }
      if (action === 'enable' || action === 'disable') {
        this.fetchedTwoFactorEnabled.set(action === 'enable')
      }
      this.resetTfState()
      if (
        (action === 'enable' || action === 'regenerate') &&
        Array.isArray(result?.recoveryCodes)
      ) {
        const codes = [
          ...new Set(
            result.recoveryCodes.filter((code): code is string => typeof code === 'string'),
          ),
        ]
        if (codes.length) {
          this.tfRecoveryCodes.set(codes)
          this.tfModal.set('recovery')
        }
      }
    } catch (err) {
      this.tfError.set(
        serverErrorMessage(err) ??
          this.t('settings.twoFactorInvalidCode', undefined, { defaultValue: 'Invalid code' }),
      )
      return
    } finally {
      this.tfLoading.set(false)
    }
    if (action === 'enable') this.onTwoFactorEnabled?.(result)
    if (action === 'regenerate') this.onTwoFactorRegenerated?.(result)
  }

  /**
   * The two-factor modal form's submit (React's inline onSubmit).
   * @param event - The native submit event.
   */
  protected submitTfForm(event: Event): void {
    event.preventDefault()
    const action = this.tfModal()
    if (action === 'enable' || action === 'disable' || action === 'regenerate') {
      void this.submitTf(action)
    }
  }

  /** Clears all two-factor modal state unconditionally. */
  private resetTfState(): void {
    this.tfModal.set(null)
    this.tfSetup.set(null)
    this.tfToken.set('')
    this.tfPassword.set('')
    this.tfRecoveryCodes.set([])
    this.recoveryAcked.set(false)
    this.recoveryAckError.set(false)
    this.recoveryCopied.set(false)
    this.tfError.set('')
    this.lastAutoSubmittedToken = ''
  }

  /**
   * Closes the two-factor modal (React's `closeTf`). Blocks closing the
   * recovery-codes step when `requireRecoveryAck` is set and unchecked.
   */
  protected closeTf(): void {
    if (this.tfModal() === 'recovery' && this.requireRecoveryAck && !this.recoveryAcked()) {
      this.recoveryAckError.set(true)
      return
    }
    this.resetTfState()
  }

  /** Copies recovery codes to the clipboard when available. */
  protected copyRecoveryCodes(): void {
    const text = this.tfRecoveryCodes().join('\n')
    void navigator.clipboard
      ?.writeText(text)
      .then(() => this.recoveryCopied.set(true))
      .catch((_err) => {
        // Clipboard unavailable in restricted context.
      })
  }

  /** Triggers a plain-text download of the recovery codes. */
  protected downloadRecoveryCodes(): void {
    triggerTextDownload(
      this.recoveryCodesFilename ?? 'recovery-codes.txt',
      `${this.tfRecoveryCodes().join('\n')}\n`,
    )
  }

  /**
   * Updates the recovery-code acknowledgment checkbox state.
   * @param checked - Whether the checkbox is checked.
   */
  protected onRecoveryAckChange(checked: boolean): void {
    this.recoveryAcked.set(checked)
    if (checked) this.recoveryAckError.set(false)
  }

  /**
   * Submits the change-password form (React's `handleChangePassword`).
   * @param event - The native submit event.
   */
  protected async submitPassword(event: Event): Promise<void> {
    event.preventDefault()
    if (this.pwPending() || this.pwStatus() === 'pending') return
    const currentPassword = this.currentPassword()
    const newPassword = this.newPassword()
    if (!currentPassword) {
      this.pwCustomError.set(
        this.t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    if (!newPassword) {
      this.pwCustomError.set(
        this.t('settings.newPasswordRequired', undefined, {
          defaultValue: 'Enter a new password.',
        }),
      )
      return
    }
    if (this.minPasswordLength && newPassword.length < this.minPasswordLength) {
      this.pwCustomError.set(
        this.t(
          'settings.passwordMinLength',
          { min: this.minPasswordLength },
          { defaultValue: 'Password must be at least {{min}} characters.' },
        ),
      )
      return
    }
    const code = this.pwTwoFactorCode().trim()
    const needsCode = this.needsTwoFactorOnPasswordChange()
    if (needsCode && !code) {
      this.pwCustomError.set(
        this.t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    this.pwCustomError.set('')
    if (this.onChangePassword || needsCode) {
      const userId = this.auth.user()?.id
      if (!this.onChangePassword && !userId) return
      this.pwPending.set(true)
      try {
        if (this.onChangePassword) {
          await this.onChangePassword({
            currentPassword: this.currentPassword(),
            newPassword: this.newPassword(),
            ...(needsCode ? { twoFactorCode: code } : {}),
          })
        } else {
          await this.http.patch(`/api/users/${userId}/password`, {
            currentPassword: this.currentPassword(),
            newPassword: this.newPassword(),
            twoFactorCode: code,
          })
        }
        this.showPasswordModal.set(false)
        this.currentPassword.set('')
        this.newPassword.set('')
        this.pwTwoFactorCode.set('')
        this.pwCustomError.set('')
        this.pw.reset?.()
        this.pwVersion.update((version) => version + 1)
      } catch (err) {
        this.pwCustomError.set(
          serverErrorMessage(err) ??
            this.t('settings.changePasswordModal.error', undefined, {
              defaultValue: 'Failed to change password.',
            }),
        )
      } finally {
        this.pwPending.set(false)
      }
      return
    }
    this.pwVersion.update((version) => version + 1)
    try {
      await this.pw.changePassword(this.currentPassword(), this.newPassword())
      this.showPasswordModal.set(false)
      this.currentPassword.set('')
      this.newPassword.set('')
      this.pwTwoFactorCode.set('')
      this.pw.reset?.()
    } catch (_error) {
      // Error tracked in hook state — useChangePassword surfaces it via `error`.
    } finally {
      this.pwVersion.update((version) => version + 1)
    }
  }
}

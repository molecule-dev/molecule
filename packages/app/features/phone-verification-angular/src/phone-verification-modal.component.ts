/**
 * PhoneVerificationModal component (React parity).
 *
 * @module
 */

import {
  Component,
  type DoCheck,
  ElementRef,
  inject,
  type OnDestroy,
  type OnInit,
  signal,
} from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  useHttpClient,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import { serverErrorMessage } from '@molecule/app-http'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Flex, Input, Modal } from '@molecule/app-ui-angular'

import type {
  PhoneVerificationConfirmInput,
  PhoneVerificationConfirmOutput,
  PhoneVerificationModalProps,
  PhoneVerificationRequestInput,
  PhoneVerificationRequestOutput,
} from './types.js'

/**
 * Reads the string value from a field change event's target element.
 *
 * @param event - The DOM or kit field change event.
 * @returns The target input's string value, or an empty string.
 */
function readInputValue(event: Event): string {
  const target = event.target as { value?: unknown } | null
  return target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Two-step phone verification modal (phone entry with optional re-authentication ->
 * SMS OTP verification with optional auto-submit and resend cooldown).
 *
 * The host leaves the page via {@link MolPlacement} and delegates blocking modal
 * semantics (portal, focus trap, Escape dismissal, scroll lock) to `<mol-modal>`.
 */
@Component({
  selector: 'mol-phone-verification-modal',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Alert, Button, Flex, Input, Modal],
  inputs: [
    'open',
    'onClose',
    'initialPhone',
    'isChanging',
    'requirePassword',
    'requireTwoFactor',
    'codeLength',
    'autoSubmitCode',
    'requestEndpoint',
    'confirmEndpoint',
    'onRequestCode',
    'onConfirmCode',
    'onVerified',
    'className',
    'dataMolId',
  ],
  template: `<mol-modal [open]="open" (close)="handleModalClose()" [title]="modalTitle()">
    <div
      [class]="cm.cn(cm.stack(4), className)"
      [attr.data-mol-id]="dataMolId ?? 'phone-verification-modal'"
    >
      @if (error(); as errorMessage) {
        <div mol-alert [status]="'error'">{{ errorMessage }}</div>
      }

      @if (step() === 'phone') {
        <form novalidate (submit)="handleRequestSubmit($event)" [class]="cm.stack(4)">
          <div [class]="cm.stack(1)">
            <div
              mol-input
              type="tel"
              name="phone"
              autocomplete="tel"
              [label]="
                t('phoneVerification.phoneLabel', undefined, { defaultValue: 'Phone number' })
              "
              [placeholder]="
                t('phoneVerification.phonePlaceholder', undefined, {
                  defaultValue: '+1 415 555 2671',
                })
              "
              [value]="phone()"
              (change)="onPhoneChange($event)"
              [required]="true"
              data-mol-id="phone-verification-phone-input"
            ></div>
            <p [class]="cm.cn(cm.textSize('xs'), cm.textMuted)">
              {{
                t('phoneVerification.phoneHelp', undefined, {
                  defaultValue: 'Include your country code (for example +1).',
                })
              }}
            </p>
          </div>

          @if (effectiveRequirePassword()) {
            <div
              mol-input
              type="password"
              name="currentPassword"
              autocomplete="current-password"
              [label]="
                t('phoneVerification.currentPasswordLabel', undefined, {
                  defaultValue: 'Current password',
                })
              "
              [value]="currentPassword()"
              (change)="onPasswordChange($event)"
              [required]="true"
              data-mol-id="phone-verification-password-input"
            ></div>
          }

          @if (effectiveRequireTwoFactor()) {
            <div
              mol-input
              type="text"
              name="twoFactorCode"
              inputmode="numeric"
              autocomplete="one-time-code"
              [label]="
                t('phoneVerification.twoFactorCodeLabel', undefined, {
                  defaultValue: 'Two-factor code',
                })
              "
              [value]="twoFactorCode()"
              (change)="onTwoFactorChange($event)"
              [required]="true"
              data-mol-id="phone-verification-2fa-input"
            ></div>
          }

          <div mol-flex [justify]="'end'" [gap]="'sm'">
            <button
              mol-button
              [variant]="'ghost'"
              (click)="handleModalClose()"
              [disabled]="loading()"
            >
              {{ t('phoneVerification.cancel', undefined, { defaultValue: 'Cancel' }) }}
            </button>
            <button
              mol-button
              type="submit"
              [loading]="loading()"
              data-mol-id="phone-verification-send"
            >
              @if (loading()) {
                {{ t('phoneVerification.sending', undefined, { defaultValue: 'Sending...' }) }}
              } @else {
                {{ t('phoneVerification.sendCode', undefined, { defaultValue: 'Send code' }) }}
              }
            </button>
          </div>
        </form>
      } @else {
        <form novalidate (submit)="handleConfirmSubmit($event)" [class]="cm.stack(4)">
          <p [class]="cm.textSize('sm')">
            {{ codeSentText() }}
          </p>

          <div
            mol-input
            type="text"
            name="code"
            inputmode="numeric"
            autocomplete="one-time-code"
            [label]="
              t('phoneVerification.codeLabel', undefined, { defaultValue: 'Verification code' })
            "
            [placeholder]="
              t('phoneVerification.codePlaceholder', undefined, { defaultValue: '123456' })
            "
            [value]="code()"
            (change)="onCodeChange($event)"
            [required]="true"
            data-mol-id="phone-verification-code-input"
          ></div>

          <div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'">
            <button
              mol-button
              [variant]="'ghost'"
              [size]="'sm'"
              [disabled]="loading() || resendSeconds() > 0"
              (click)="resend()"
              data-mol-id="phone-verification-resend"
            >
              @if (resendSeconds() > 0) {
                {{ resendInText() }}
              } @else {
                {{ t('phoneVerification.resendCode', undefined, { defaultValue: 'Resend code' }) }}
              }
            </button>

            <div mol-flex [gap]="'sm'">
              <button
                mol-button
                [variant]="'ghost'"
                [disabled]="loading()"
                (click)="handleBack()"
                data-mol-id="phone-verification-back"
              >
                {{ t('phoneVerification.back', undefined, { defaultValue: 'Back' }) }}
              </button>
              <button
                mol-button
                type="submit"
                [loading]="loading()"
                data-mol-id="phone-verification-confirm"
              >
                @if (loading()) {
                  {{
                    t('phoneVerification.verifying', undefined, { defaultValue: 'Verifying...' })
                  }}
                } @else {
                  {{
                    t('phoneVerification.confirmCode', undefined, { defaultValue: 'Verify code' })
                  }}
                }
              </button>
            </div>
          </div>
        </form>
      }

      <ng-content></ng-content>
    </div>
  </mol-modal>`,
})
export class PhoneVerificationModal
  implements OnInit, DoCheck, OnDestroy, PhoneVerificationModalProps
{
  /** Controls whether the verification modal is open. */
  open = false
  /** Called when the modal requests to close. */
  onClose: () => void = () => {}
  /** Initial phone number prefilled when opening the modal. */
  initialPhone?: string = ''
  /** Use the "Change phone number" title instead of "Verify phone number". */
  isChanging?: boolean = false
  /** Require the user's current password on step 1. */
  requirePassword?: boolean = false
  /** Require a two-factor code on step 1. */
  requireTwoFactor?: boolean = false
  /** Expected number of digits in the verification code. Defaults to `6`. */
  codeLength?: number = 6
  /** Automatically submit step 2 once `codeLength` digits are entered. Defaults to `true`. */
  autoSubmitCode?: boolean = true
  /** API endpoint used when `onRequestCode` is omitted. Defaults to `'/api/phone-verification/request'`. */
  requestEndpoint?: string = '/api/phone-verification/request'
  /** API endpoint used when `onConfirmCode` is omitted. Defaults to `'/api/phone-verification/confirm'`. */
  confirmEndpoint?: string = '/api/phone-verification/confirm'
  /** Custom handler replacing `POST <requestEndpoint>`. */
  onRequestCode?: PhoneVerificationModalProps['onRequestCode']
  /** Custom handler replacing `POST <confirmEndpoint>`. */
  onConfirmCode?: PhoneVerificationModalProps['onConfirmCode']
  /** Called with the verified phone number after step 2 succeeds. */
  onVerified?: (phone: string) => void
  /** Classes applied to the modal body wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the modal body wrapper. */
  dataMolId?: string

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()
  /** Translation helper for the template. */
  protected readonly t = this.i18n.t
  /** The bonded ClassMap. */
  protected readonly cm: UIClassMap = getClassMap()

  private readonly http = useHttpClient()
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  /** Current wizard step (`'phone'` or `'code'`). */
  protected readonly step = signal<'phone' | 'code'>('phone')
  /** Phone number input value. */
  protected readonly phone = signal('')
  /** Normalized phone number returned by or sent to step 1. */
  protected readonly sentPhone = signal('')
  /** Masked or normalized phone number displayed on step 2. */
  protected readonly displayPhone = signal('')
  /** Current password input value for re-authentication. */
  protected readonly currentPassword = signal('')
  /** Two-factor code input value for re-authentication. */
  protected readonly twoFactorCode = signal('')
  /** SMS verification code input value. */
  protected readonly code = signal('')
  /** Whether a request or confirmation call is in flight. */
  protected readonly loading = signal(false)
  /** Inline validation or server error message. */
  protected readonly error = signal('')
  /** Remaining cooldown seconds before resend is enabled. */
  protected readonly resendSeconds = signal(0)

  private lastAutoSubmittedCode = ''
  private resendTimer: ReturnType<typeof setTimeout> | null = null
  private lastOpen = false
  private lastInitialPhone: string | undefined = undefined

  /** Places the modal in the host's position and removes the empty wrapper host. */
  constructor() {
    usePlacement(() => {
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /** Initializes state if the modal starts open. */
  ngOnInit(): void {
    this.syncOpenReset()
  }

  /** Resets modal state whenever `open` opens or `initialPhone` changes while open. */
  ngDoCheck(): void {
    this.syncOpenReset()
  }

  /** Clears any active resend countdown timer on destroy. */
  ngOnDestroy(): void {
    this.clearResendTimer()
  }

  /**
   * Whether step 1 requires the user's current password.
   * @returns True when password re-authentication is enabled.
   */
  protected effectiveRequirePassword(): boolean {
    return Boolean(this.requirePassword)
  }

  /**
   * Whether step 1 requires a two-factor code.
   * @returns True when two-factor re-authentication is enabled.
   */
  protected effectiveRequireTwoFactor(): boolean {
    return Boolean(this.requireTwoFactor)
  }

  /**
   * Computes the modal title for verify vs. change mode.
   * @returns The localized modal title.
   */
  protected modalTitle(): string {
    return this.isChanging
      ? this.t('phoneVerification.changeModalTitle', undefined, {
          defaultValue: 'Change phone number',
        })
      : this.t('phoneVerification.modalTitle', undefined, {
          defaultValue: 'Verify phone number',
        })
  }

  /** Localized prompt showing which phone number received the verification code. */
  protected codeSentText(): string {
    return this.t(
      'phoneVerification.codeSentTo',
      { phone: this.displayPhone() || this.sentPhone() },
      { defaultValue: 'Enter the verification code sent to {{phone}}.' },
    )
  }

  /** Localized resend cooldown countdown label. */
  protected resendInText(): string {
    return this.t(
      'phoneVerification.resendIn',
      { seconds: this.resendSeconds() },
      { defaultValue: 'Resend in {{seconds}}s' },
    )
  }

  /** Invokes the caller's `onClose` callback. */
  protected handleModalClose(): void {
    this.onClose?.()
  }

  /**
   * Updates the phone field and clears any active error.
   * @param event - Field change event.
   */
  protected onPhoneChange(event: Event): void {
    this.phone.set(readInputValue(event))
    if (this.error()) this.error.set('')
  }

  /**
   * Updates the current password field and clears any active error.
   * @param event - Field change event.
   */
  protected onPasswordChange(event: Event): void {
    this.currentPassword.set(readInputValue(event))
    if (this.error()) this.error.set('')
  }

  /**
   * Updates the two-factor code field and clears any active error.
   * @param event - Field change event.
   */
  protected onTwoFactorChange(event: Event): void {
    this.twoFactorCode.set(readInputValue(event))
    if (this.error()) this.error.set('')
  }

  /**
   * Updates the verification code field and triggers auto-submit once `codeLength` digits are entered.
   * @param event - Field change event.
   */
  protected onCodeChange(event: Event): void {
    const next = readInputValue(event)
    this.code.set(next)
    if (this.error()) this.error.set('')
    const digits = next.replace(/\D/g, '')
    const expectedLength = this.codeLength ?? 6
    const shouldAutoSubmit = this.autoSubmitCode !== false
    if (
      shouldAutoSubmit &&
      !this.loading() &&
      digits.length === expectedLength &&
      this.lastAutoSubmittedCode !== digits
    ) {
      this.lastAutoSubmittedCode = digits
      void this.submitConfirm(digits)
    }
  }

  /**
   * Handles step 1 form submission.
   * @param event - Native form submit event.
   */
  protected handleRequestSubmit(event: Event): void {
    event.preventDefault()
    void this.submitRequest()
  }

  /**
   * Handles step 2 form submission.
   * @param event - Native form submit event.
   */
  protected handleConfirmSubmit(event: Event): void {
    event.preventDefault()
    void this.submitConfirm(this.code())
  }

  /** Re-requests a verification code from step 2. */
  protected resend(): void {
    void this.submitRequest()
  }

  /** Returns to step 1 while clearing step 2 input and errors. */
  protected handleBack(): void {
    this.step.set('phone')
    this.code.set('')
    this.error.set('')
    this.lastAutoSubmittedCode = ''
  }

  /** Syncs open/initialPhone changes to match React's `[open, initialPhone]` reset effect. */
  private syncOpenReset(): void {
    const currentOpen = Boolean(this.open)
    const currentInitial = this.initialPhone ?? ''
    if (currentOpen !== this.lastOpen || currentInitial !== this.lastInitialPhone) {
      this.lastOpen = currentOpen
      this.lastInitialPhone = currentInitial
      if (currentOpen) {
        this.resetModalState(currentInitial)
      }
    }
  }

  /**
   * Resets wizard fields, errors, loading state, and resend timer when opening.
   * @param initial - Prefilled phone value.
   */
  private resetModalState(initial: string): void {
    this.clearResendTimer()
    this.step.set('phone')
    this.phone.set(initial)
    this.sentPhone.set('')
    this.displayPhone.set('')
    this.currentPassword.set('')
    this.twoFactorCode.set('')
    this.code.set('')
    this.error.set('')
    this.loading.set(false)
    this.resendSeconds.set(0)
    this.lastAutoSubmittedCode = ''
  }

  /** Stops any active resend cooldown timeout. */
  private clearResendTimer(): void {
    if (this.resendTimer !== null) {
      clearTimeout(this.resendTimer)
      this.resendTimer = null
    }
  }

  /**
   * Starts the 1-second resend cooldown timer.
   * @param seconds - Cooldown duration in seconds.
   */
  private startResendCountdown(seconds: number): void {
    this.clearResendTimer()
    const initial = Math.ceil(seconds)
    if (initial <= 0) {
      this.resendSeconds.set(0)
      return
    }
    this.resendSeconds.set(initial)
    const tick = (): void => {
      this.resendTimer = setTimeout(() => {
        this.resendTimer = null
        const next = Math.max(0, this.resendSeconds() - 1)
        this.resendSeconds.set(next)
        if (next > 0) {
          tick()
        }
      }, 1000)
    }
    tick()
  }

  /** Validates step 1 inputs and requests an SMS verification code. */
  private async submitRequest(): Promise<void> {
    const trimmedPhone = this.phone().trim()
    if (!trimmedPhone) {
      this.error.set(
        this.t('phoneVerification.phoneRequired', undefined, {
          defaultValue: 'Enter your phone number.',
        }),
      )
      return
    }
    if (this.effectiveRequirePassword() && !this.currentPassword()) {
      this.error.set(
        this.t('phoneVerification.passwordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    if (this.effectiveRequireTwoFactor() && !this.twoFactorCode().trim()) {
      this.error.set(
        this.t('phoneVerification.twoFactorRequired', undefined, {
          defaultValue: 'Enter your two-factor code.',
        }),
      )
      return
    }

    this.loading.set(true)
    this.error.set('')
    const payload: PhoneVerificationRequestInput = {
      phone: trimmedPhone,
      ...(this.effectiveRequirePassword() ? { currentPassword: this.currentPassword() } : {}),
      ...(this.effectiveRequireTwoFactor() ? { twoFactorCode: this.twoFactorCode().trim() } : {}),
    }
    try {
      let result: PhoneVerificationRequestOutput | void
      if (this.onRequestCode) {
        result = await this.onRequestCode(payload)
      } else {
        const res = await this.http.post<PhoneVerificationRequestOutput>(
          this.requestEndpoint ?? '/api/phone-verification/request',
          payload,
        )
        result = res.data
      }
      const normalizedPhone = typeof result?.phone === 'string' ? result.phone.trim() : ''
      const nextPhone = normalizedPhone || trimmedPhone
      if (normalizedPhone) {
        this.phone.set(normalizedPhone)
      }
      this.sentPhone.set(nextPhone)
      this.displayPhone.set(result?.maskedPhone || nextPhone)
      this.code.set('')
      this.lastAutoSubmittedCode = ''
      this.step.set('code')
      if (result?.resendAfterSeconds && result.resendAfterSeconds > 0) {
        this.startResendCountdown(result.resendAfterSeconds)
      }
    } catch (err) {
      this.error.set(
        serverErrorMessage(err) ??
          (err instanceof Error && err.message.trim() ? err.message : null) ??
          this.t('phoneVerification.requestFailed', undefined, {
            defaultValue: 'Could not send verification code.',
          }),
      )
    } finally {
      this.loading.set(false)
    }
  }

  /**
   * Validates and submits the SMS verification code.
   * @param rawCode - Raw verification code input.
   */
  private async submitConfirm(rawCode: string): Promise<void> {
    const cleaned = rawCode.replace(/[\s-]+/g, '')
    if (!cleaned) {
      this.error.set(
        this.t('phoneVerification.codeRequired', undefined, {
          defaultValue: 'Enter the verification code.',
        }),
      )
      return
    }

    this.loading.set(true)
    this.error.set('')
    const targetPhone = this.sentPhone() || this.phone().trim()
    const payload: PhoneVerificationConfirmInput = { code: cleaned, phone: targetPhone }
    try {
      let result: PhoneVerificationConfirmOutput | void
      if (this.onConfirmCode) {
        result = await this.onConfirmCode(payload)
      } else {
        const res = await this.http.post<PhoneVerificationConfirmOutput>(
          this.confirmEndpoint ?? '/api/phone-verification/confirm',
          payload,
        )
        result = res.data
      }
      const verifiedPhone = result?.phone || targetPhone
      this.onVerified?.(verifiedPhone)
      this.onClose?.()
    } catch (err) {
      this.error.set(
        serverErrorMessage(err) ??
          (err instanceof Error && err.message.trim() ? err.message : null) ??
          this.t('phoneVerification.confirmFailed', undefined, {
            defaultValue: 'Could not verify code.',
          }),
      )
    } finally {
      this.loading.set(false)
    }
  }
}

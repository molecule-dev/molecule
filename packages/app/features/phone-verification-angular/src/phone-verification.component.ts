/**
 * PhoneVerification component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, signal } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Badge, Button, Flex } from '@molecule/app-ui-angular'

import { PhoneVerificationModal } from './phone-verification-modal.component.js'
import type { PhoneVerificationProps } from './types.js'

/**
 * Composable phone verification status row paired with {@link PhoneVerificationModal}.
 *
 * Displays the user's current phone number (or "Not set"), a verified/unverified
 * status badge, and a trigger button that opens the two-step SMS verification modal.
 * Project content into the component to render extra help text or status notes beside the row.
 */
@Component({
  selector: 'mol-phone-verification',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Badge, Button, Flex, PhoneVerificationModal],
  inputs: [
    'phone',
    'verified',
    'requirePasswordOnChange',
    'requireTwoFactorOnChange',
    'codeLength',
    'autoSubmitCode',
    'requestEndpoint',
    'confirmEndpoint',
    'onRequestCode',
    'onConfirmCode',
    'onVerified',
    'disabled',
    'className',
    'dataMolId',
  ],
  template: `<div
    [class]="cm.cn(cm.stack(2), className)"
    [attr.data-mol-id]="dataMolId ?? 'phone-verification'"
  >
    <div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'">
      <div [class]="cm.stack(1)">
        <div mol-flex [align]="'center'" [gap]="'xs'">
          <span [class]="cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))">
            {{ t('phoneVerification.label', undefined, { defaultValue: 'Phone number' }) }}
          </span>
          @if (trimmedPhone()) {
            <span
              mol-badge
              [color]="isVerified() ? 'success' : 'secondary'"
              [size]="'sm'"
              data-mol-id="phone-verification-status"
            >
              {{
                isVerified()
                  ? t('phoneVerification.verified', undefined, { defaultValue: 'Verified' })
                  : t('phoneVerification.unverified', undefined, { defaultValue: 'Not verified' })
              }}
            </span>
          }
        </div>
        <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted)" data-mol-id="phone-verification-value">
          {{
            trimmedPhone() || t('phoneVerification.notSet', undefined, { defaultValue: 'Not set' })
          }}
        </p>
      </div>

      <button
        mol-button
        [variant]="'outline'"
        [size]="'sm'"
        [disabled]="isDisabled()"
        (click)="openModal()"
        data-mol-id="phone-verification-trigger"
      >
        {{
          isVerified()
            ? t('phoneVerification.change', undefined, { defaultValue: 'Change phone' })
            : t('phoneVerification.verify', undefined, { defaultValue: 'Verify phone' })
        }}
      </button>
    </div>

    <ng-content></ng-content>

    <mol-phone-verification-modal
      [open]="modalOpen()"
      [onClose]="closeModal"
      [initialPhone]="isVerified() ? '' : trimmedPhone()"
      [isChanging]="isVerified()"
      [requirePassword]="modalRequirePassword()"
      [requireTwoFactor]="modalRequireTwoFactor()"
      [codeLength]="effectiveCodeLength()"
      [autoSubmitCode]="effectiveAutoSubmitCode()"
      [requestEndpoint]="effectiveRequestEndpoint()"
      [confirmEndpoint]="effectiveConfirmEndpoint()"
      [onRequestCode]="onRequestCode"
      [onConfirmCode]="onConfirmCode"
      [onVerified]="onVerified"
    ></mol-phone-verification-modal>
  </div>`,
})
export class PhoneVerification implements PhoneVerificationProps {
  /** Current phone number to display, if any. */
  phone?: string | null
  /** Whether the displayed phone number is verified. */
  verified?: boolean = false
  /** Require the current password inside the modal when changing an already-verified number. */
  requirePasswordOnChange?: boolean = false
  /** Require a two-factor code inside the modal when changing an already-verified number. */
  requireTwoFactorOnChange?: boolean = false
  /** Expected number of digits in the verification code. Defaults to `6`. */
  codeLength?: number = 6
  /** Automatically submit step 2 once `codeLength` digits are entered. Defaults to `true`. */
  autoSubmitCode?: boolean = true
  /** API endpoint used when `onRequestCode` is omitted. Defaults to `'/api/phone-verification/request'`. */
  requestEndpoint?: string = '/api/phone-verification/request'
  /** API endpoint used when `onConfirmCode` is omitted. Defaults to `'/api/phone-verification/confirm'`. */
  confirmEndpoint?: string = '/api/phone-verification/confirm'
  /** Custom handler replacing `POST <requestEndpoint>`. */
  onRequestCode?: PhoneVerificationProps['onRequestCode']
  /** Custom handler replacing `POST <confirmEndpoint>`. */
  onConfirmCode?: PhoneVerificationProps['onConfirmCode']
  /** Called with the verified phone number after confirmation succeeds. */
  onVerified?: (phone: string) => void
  /** Disables the verify/change trigger button. */
  disabled?: boolean = false
  /** Classes applied to the root wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root wrapper. */
  dataMolId?: string

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()
  /** Translation helper for the template. */
  protected readonly t = this.i18n.t
  /** The bonded ClassMap. */
  protected readonly cm: UIClassMap = getClassMap()
  /** Whether the verification modal is currently open. */
  protected readonly modalOpen = signal(false)

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  /** Places the root `<div>` directly in the host's position and removes the wrapper host. */
  constructor() {
    usePlacement(() => {
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /**
   * Trimmed phone string for display and modal prefill.
   * @returns The trimmed phone number, or an empty string.
   */
  protected trimmedPhone(): string {
    return typeof this.phone === 'string' ? this.phone.trim() : ''
  }

  /**
   * Whether the displayed phone number is both non-empty and verified.
   * @returns True when verified.
   */
  protected isVerified(): boolean {
    return Boolean(this.trimmedPhone() && this.verified)
  }

  /**
   * Whether the trigger button is disabled.
   * @returns True when disabled.
   */
  protected isDisabled(): boolean {
    return Boolean(this.disabled)
  }

  /**
   * Whether changing the current verified number requires the user's current password.
   * @returns True when password re-authentication is required.
   */
  protected modalRequirePassword(): boolean {
    return Boolean(this.isVerified() && this.requirePasswordOnChange)
  }

  /**
   * Whether changing the current verified number requires a two-factor code.
   * @returns True when two-factor re-authentication is required.
   */
  protected modalRequireTwoFactor(): boolean {
    return Boolean(this.isVerified() && this.requireTwoFactorOnChange)
  }

  /**
   * Effective verification code length.
   * @returns Expected code digit count.
   */
  protected effectiveCodeLength(): number {
    return this.codeLength ?? 6
  }

  /**
   * Whether step 2 auto-submits once `codeLength` digits are entered.
   * @returns True unless explicitly disabled.
   */
  protected effectiveAutoSubmitCode(): boolean {
    return this.autoSubmitCode !== false
  }

  /**
   * Effective request endpoint path.
   * @returns Endpoint URL for requesting a code.
   */
  protected effectiveRequestEndpoint(): string {
    return this.requestEndpoint ?? '/api/phone-verification/request'
  }

  /**
   * Effective confirmation endpoint path.
   * @returns Endpoint URL for confirming a code.
   */
  protected effectiveConfirmEndpoint(): string {
    return this.confirmEndpoint ?? '/api/phone-verification/confirm'
  }

  /** Opens the verification modal. */
  protected openModal(): void {
    this.modalOpen.set(true)
  }

  /** Closes the verification modal (stable callback reference for `<mol-phone-verification-modal>`). */
  protected readonly closeModal = (): void => {
    this.modalOpen.set(false)
  }
}

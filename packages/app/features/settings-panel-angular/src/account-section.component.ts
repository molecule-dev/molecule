/**
 * AccountSection component (React parity).
 *
 * @module
 */

import {
  type AfterViewInit,
  Component,
  computed,
  effect,
  ElementRef,
  EventEmitter,
  type OnInit,
  Output,
  signal,
  untracked,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  useAuth,
  useAuthClient,
  useHttpClient,
  usePlacement,
  useProfileForm,
  useTranslation,
} from '@molecule/app-angular'
import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Input, Modal, Spinner } from '@molecule/app-ui-angular'

import {
  CollapsibleSectionState,
  sectionRootClass,
  SettingsSectionFrame,
} from './section-chrome.js'
import type { AccountField, AccountSectionProps } from './types.js'

export type { AccountField } from './types.js'

/** The controlled values the account form edits (React's local `AccountValues`). */
export interface AccountValues {
  name: string
  email: string
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Seeds initial custom-field values from explicit `initialValues` or the signed-in user record.
 * @param fields - The custom field definitions.
 * @param initialValues - Optional explicit initial values.
 * @param user - The currently authenticated user record.
 * @returns A map from field name to initial string value.
 */
function seedFieldValues(
  fields: readonly AccountField[],
  initialValues: Record<string, string> | undefined,
  user: UserProfile | null | undefined,
): Record<string, string> {
  const record = (user ?? {}) as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const field of fields) {
    if (initialValues && typeof initialValues[field.name] === 'string') {
      out[field.name] = initialValues[field.name]
    } else if (typeof record[field.name] === 'string') {
      out[field.name] = record[field.name] as string
    } else {
      out[field.name] = ''
    }
  }
  return out
}

/**
 * AccountSection component.
 *
 * Account fields over the shared profile lifecycle. Background validation uses
 * the auth client's configured route, mapping and session ownership guards.
 *
 * `UserProfile.email` is optional (phone/handle accounts have none), so email
 * is validated only when non-empty and a blank email is never sent: clearing
 * the field leaves the stored address untouched, and a name-only account can
 * still save its name.
 *
 * Pass `fields` to configure custom profile inputs (such as first/last name or
 * a backup email marked `sensitive: true` for re-authentication) without
 * reimplementing the section wrapper or save/re-auth flow.
 *
 * The host IS the `<section>` React renders. Blur-to-save in default mode is
 * wired on the `<form>` (`focusout` bubbles from the inputs) and dispatches on
 * the blurred control's id — exactly React's per-input `saveOnBlur`.
 */
@Component({
  selector: 'section[mol-settings-account]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Alert, Button, Input, Modal, SettingsSectionFrame, Spinner],
  inputs: [
    'className',
    'dataMolId',
    'variant',
    'collapsible',
    'defaultOpen',
    'open',
    'onOpenChange',
    'summary',
    'showName',
    'showEmail',
    'fields',
    'initialValues',
    'saveMode',
    'onSave',
    'onReauth',
    'reauthTwoFactor',
  ],
  outputs: ['openChange'],
  host: {
    '[class]': 'rootClass()',
    '[attr.aria-labelledby]': 'section.ids.headingId',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<mol-settings-section-frame
      [title]="t('settings.account', undefined, { defaultValue: 'Account' })"
      [headingId]="section.ids.headingId"
      [contentId]="section.ids.contentId"
      [dataMolId]="dataMolId"
      [collapsible]="collapsible"
      [isOpen]="section.isOpen()"
      [summary]="summary"
      (toggle)="toggleOpen()"
    >
      @if (hasCustomFields() ? customSaving() : profile.isSubmitting()) {
        <div slot="headerAddon" mol-spinner [size]="'xs'"></div>
      }
      @if (hasCustomFields()) {
        <form novalidate [class]="cm.stack(3)" (submit)="submitCustomForm($event)">
          @for (field of activeFields(); track field.name) {
            <div>
              <div
                mol-input
                [id]="customFieldId(field)"
                [label]="field.label"
                [type]="field.type ?? 'text'"
                [value]="customValues()[field.name] ?? ''"
                (change)="customFieldChange(field, $event)"
                [onBlur]="(saveMode ?? 'submit') === 'blur' ? customBlurHandler : undefined"
                [attr.autocomplete]="field.autoComplete ?? null"
                [attr.maxlength]="field.maxLength ?? null"
                [required]="field.required"
                [size]="'sm'"
                [aria-invalid]="customFieldError(field) ? true : undefined"
                [aria-describedby]="customFieldError(field) ? customFieldErrorId(field) : undefined"
                [data-mol-id]="'account-field-' + field.name"
              ></div>
              @if (customFieldError(field); as fieldError) {
                <p
                  [id]="customFieldErrorId(field)"
                  role="alert"
                  [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))"
                >
                  {{ fieldError }}
                </p>
              }
            </div>
          }
          @if (customSaveError(); as customError) {
            <p role="alert" [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))">
              {{ customError }}
            </p>
          }
          @if ((saveMode ?? 'submit') === 'submit') {
            <div>
              <button
                mol-button
                type="submit"
                [size]="'sm'"
                [disabled]="!customDirty() || customSaving()"
                data-mol-id="account-save"
              >
                @if (customSaving()) {
                  {{ t('settings.saving', undefined, { defaultValue: 'Saving...' }) }}
                } @else if (customSaved()) {
                  {{ t('settings.saved', undefined, { defaultValue: 'Saved' }) }}
                } @else {
                  {{ t('settings.save', undefined, { defaultValue: 'Save' }) }}
                }
              </button>
            </div>
          }
        </form>
      } @else if (showName !== false || showEmail !== false) {
        <form
          [class]="cm.stack(3)"
          (submit)="submitForm($event)"
          (focusout)="saveOnFormBlur($event)"
        >
          @if (showName !== false) {
            <div>
              <div
                mol-input
                #nameField
                [id]="'settings-name'"
                [label]="t('settings.name', undefined, { defaultValue: 'Name' })"
                type="text"
                autocomplete="name"
                [size]="'sm'"
                [value]="nameValue()"
                [name]="'name'"
                (change)="nameChange($event)"
              ></div>
            </div>
          }
          @if (showEmail !== false) {
            <div>
              <div
                mol-input
                #emailField
                [id]="'settings-email'"
                [label]="t('settings.email', undefined, { defaultValue: 'Email' })"
                type="email"
                autocomplete="email"
                [size]="'sm'"
                [value]="emailValue()"
                [name]="'email'"
                (change)="emailChange($event)"
              ></div>
              @if (emailError(); as fieldError) {
                <p
                  id="settings-email-error"
                  role="alert"
                  [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))"
                >
                  {{ fieldError }}
                </p>
              }
              @if (saveError(); as submitError) {
                <p role="alert" [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))">
                  {{ submitError }}
                </p>
              }
            </div>
          } @else if (saveError(); as submitError) {
            <p role="alert" [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))">
              {{ submitError }}
            </p>
          }
        </form>
      }
      <div #childrenWrap [class]="cm.sp('mt', 3)"><ng-content></ng-content></div>
    </mol-settings-section-frame>
    @if (hasCustomFields()) {
      <mol-modal
        [open]="pendingSensitivePatch() !== null"
        (close)="closeReauthModal()"
        [title]="t('settings.reauthTitle', undefined, { defaultValue: 'Confirm your identity' })"
      >
        @if (reauthError(); as modalError) {
          <div mol-alert [status]="'error'" [className]="cm.sp('mb', 4)">{{ modalError }}</div>
        }
        <form novalidate [class]="cm.stack(4)" (submit)="confirmReauth($event)">
          <div>
            <div
              mol-input
              [id]="'account-reauth-password'"
              [label]="
                t('settings.twoFactorPassword', undefined, { defaultValue: 'Current password' })
              "
              type="password"
              autocomplete="current-password"
              [required]="true"
              [value]="reauthPassword()"
              (change)="reauthPassword.set($any($event.target).value)"
              data-mol-id="account-reauth-password"
            ></div>
          </div>
          @if (reauthTwoFactor) {
            <div>
              <div
                mol-input
                [id]="'account-reauth-two-factor'"
                [label]="
                  t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })
                "
                type="text"
                autocomplete="one-time-code"
                [required]="true"
                [value]="reauthCode()"
                (change)="reauthCode.set($any($event.target).value)"
                data-mol-id="account-reauth-two-factor"
              ></div>
            </div>
          }
          <button
            mol-button
            type="submit"
            [fullWidth]="true"
            [loading]="reauthBusy()"
            data-mol-id="account-reauth-confirm"
          >
            {{ t('settings.confirm', undefined, { defaultValue: 'Confirm' }) }}
          </button>
        </form>
      </mol-modal>
    }`,
})
export class AccountSection implements OnInit, AfterViewInit, AccountSectionProps {
  /** Additional classes on the section root. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain' = 'card'
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
  /** Emits whenever the user toggles a collapsible section. */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** Shared collapsible state and generated heading/region ids. */
  protected readonly section = new CollapsibleSectionState()

  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  get collapsible(): boolean {
    return this.section.collapsible
  }

  /**
   * Sets whether the section is collapsible.
   * @param value - Boolean or bare attribute value.
   */
  set collapsible(value: boolean | '' | undefined) {
    this.section.collapsible = value
  }

  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  get defaultOpen(): boolean {
    return this.section.defaultOpen
  }

  /**
   * Sets the initial uncontrolled open state.
   * @param value - Boolean or bare attribute value.
   */
  set defaultOpen(value: boolean | '' | undefined) {
    this.section.defaultOpen = value
  }

  /** Controlled expanded state when `collapsible` is `true`. */
  get open(): boolean | undefined {
    return this.section.open
  }

  /**
   * Sets the controlled expanded state.
   * @param value - Boolean, bare attribute value, or `undefined` for uncontrolled mode.
   */
  set open(value: boolean | '' | undefined) {
    this.section.open = value
  }

  /** Show the built-in name field (ignored when `fields` is supplied). Defaults to true. */
  showName?: boolean = true
  /** Controls whether custom fields save on form submit (`'submit'`) or on blur (`'blur'`). */
  saveMode?: 'blur' | 'submit' = 'submit'
  /** Custom save handler for `fields` mode. */
  onSave?: (patch: Record<string, unknown>) => void | Promise<void>
  /** Custom re-authentication hook invoked when any `sensitive: true` field changes. */
  onReauth?: (
    changedSensitiveFields: string[],
    patch: Record<string, string>,
  ) => Promise<Record<string, unknown> | null>
  /** Include a two-factor code field in the built-in re-authentication modal. */
  reauthTwoFactor?: boolean = false

  private readonly fieldsSignal = signal<readonly AccountField[] | undefined>(undefined)
  private readonly initialValuesSignal = signal<Record<string, string> | undefined>(undefined)

  /** Custom profile fields replacing the built-in name/email inputs. */
  get fields(): readonly AccountField[] | undefined {
    return this.fieldsSignal()
  }

  /**
   * Sets the custom profile fields.
   * @param value - Field definitions, or undefined for the built-in name/email fields.
   */
  set fields(value: readonly AccountField[] | undefined) {
    this.fieldsSignal.set(value)
  }

  /** Initial values for `fields`. */
  get initialValues(): Record<string, string> | undefined {
    return this.initialValuesSignal()
  }

  /**
   * Sets the initial values for `fields`.
   * @param value - Map from field name to initial string value.
   */
  set initialValues(value: Record<string, string> | undefined) {
    this.initialValuesSignal.set(value)
  }

  /** Active custom fields array (empty in default mode). */
  protected readonly activeFields = computed<readonly AccountField[]>(
    () => this.fieldsSignal() ?? [],
  )

  /** Whether custom `fields` mode is active. */
  protected readonly hasCustomFields = computed(() => this.activeFields().length > 0)

  /** The account fields over the shared profile lifecycle (default mode). */
  protected readonly profile = useProfileForm<UserProfile, AccountValues>({
    defaultValues: { name: '', email: '' },
    toValues: (user) => ({ name: user.name ?? '', email: user.email ?? '' }),
    toPatch: ({ name, email }) => ({
      ...(this.showName !== false && name !== undefined ? { name } : {}),
      ...(this.showEmail !== false && email ? { email } : {}),
    }),
  })

  /** The name field's registration (its onChange marks the field edited). */
  protected readonly nameReg = this.profile.register('name')
  /** The email field's registration, with the email format validation. */
  protected emailReg = this.profile.register('email', { email: true })

  private emailVisible = true

  /** Show the built-in email field (ignored when `fields` is supplied). Defaults to true. */
  get showEmail(): boolean {
    return this.emailVisible
  }

  /**
   * Enables email validation only while its field is visible.
   * @param value - Whether to show the built-in email field.
   */
  set showEmail(value: boolean | undefined) {
    const visible = value !== false
    if (visible === this.emailVisible) return
    this.emailVisible = visible
    this.emailReg = this.profile.register('email', { email: visible })
  }

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  private readonly auth = useAuth<UserProfile>()
  private readonly authClient = useAuthClient<UserProfile>()
  private readonly http = useHttpClient()

  /** Wrapper around projected children (applied only in custom `fields` mode when non-empty). */
  @ViewChild('childrenWrap') private childrenWrap?: ElementRef<HTMLDivElement>

  /** The name field's host (the native control is looked up inside it). */
  @ViewChild('nameField', { read: ElementRef }) nameField?: ElementRef<HTMLElement>
  private emailFieldHost?: ElementRef<HTMLElement>
  /** The email field's host. */
  get emailField(): ElementRef<HTMLElement> | undefined {
    return this.emailFieldHost
  }

  /**
   * Syncs the native field when Angular recreates the input.
   * @param host - The email field's current host.
   */
  @ViewChild('emailField', { read: ElementRef })
  set emailField(host: ElementRef<HTMLElement> | undefined) {
    this.emailFieldHost = host
    this.syncEmailAria(this.emailError())
  }

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** The translation function for the template. */
  protected t = this.i18n.t

  /** The name field's controlled value (form state is the change signal). */
  protected readonly nameValue = computed(() => {
    void this.profile.formState()
    return this.profile.getValue('name')
  })

  /** The email field's controlled value. */
  protected readonly emailValue = computed(() => {
    void this.profile.formState()
    return this.profile.getValue('email')
  })

  /** The email field's validation message, or null when valid. */
  protected readonly emailError = computed(() => {
    void this.profile.formState()
    return this.profile.getError('email') ?? null
  })

  /** The latest save failure's display text, or null. */
  protected readonly saveError = computed((): string | null => {
    const error = this.profile.error()
    if (!error) return null
    return error instanceof Error
      ? error.message
      : this.t('settings.failedToUpdateProfile', undefined, {
          defaultValue: 'Failed to update profile',
        })
  })

  /** Custom-fields state signals. */
  private readonly customBaseline = signal<Record<string, string>>({})
  protected readonly customValues = signal<Record<string, string>>({})
  private readonly customFieldErrors = signal<Record<string, string>>({})
  protected readonly customSaveError = signal('')
  protected readonly customSaving = signal(false)
  protected readonly customSaved = signal(false)

  /** Re-authentication modal state signals. */
  protected readonly pendingSensitivePatch = signal<Record<string, string> | null>(null)
  protected readonly reauthPassword = signal('')
  protected readonly reauthCode = signal('')
  protected readonly reauthError = signal('')
  protected readonly reauthBusy = signal(false)

  private lastSeedKey = ''

  /** Trimmed custom-field values keyed by field name. */
  private readonly normalizedCustomValues = computed<Record<string, string>>(() => {
    const fields = this.activeFields()
    const values = this.customValues()
    const out: Record<string, string> = {}
    for (const field of fields) out[field.name] = (values[field.name] ?? '').trim()
    return out
  })

  /** Whether any custom field differs from its saved baseline. */
  protected readonly customDirty = computed(() => {
    const fields = this.activeFields()
    const normalized = this.normalizedCustomValues()
    const baseline = this.customBaseline()
    return fields.some((field) => normalized[field.name] !== (baseline[field.name] ?? '').trim())
  })

  /** Blur callback passed to custom-field inputs when `saveMode === 'blur'`. */
  protected readonly customBlurHandler = (): void => {
    void this.triggerCustomSave()
  }

  /** The cached native email control (re-resolved when the view is rebuilt). */
  private emailControl: HTMLInputElement | null = null

  /**
   * Wires default-mode aria sync, children spacing wrapper, and custom-field seed updates.
   */
  constructor() {
    usePlacement((hasContent) => {
      const wrap = this.childrenWrap?.nativeElement
      if (!wrap) return
      const hasChildren = hasContent(wrap)
      if (this.hasCustomFields()) {
        setElementPresent(wrap, hasChildren)
      } else {
        placeContentBefore(wrap, wrap)
        setElementPresent(wrap, false)
      }
    })
    // React's rest props on the email input: present with the error target
    // while the field is invalid, REMOVED while valid. An effect (view hooks
    // are skipped by signal-driven refreshes) keeps it exact.
    effect(() => {
      const error = this.emailError()
      untracked(() => this.syncEmailAria(error))
    })
    effect(() => {
      const fields = this.fieldsSignal()
      const initial = this.initialValuesSignal()
      const user = this.auth.user()
      untracked(() => this.syncCustomSeed(fields, initial, user))
    })
  }

  /**
   * Starts background session validation in default mode (React's mount effect),
   * or seeds custom fields once inputs are bound.
   */
  ngOnInit(): void {
    this.section.init()
    if (this.hasCustomFields()) {
      this.syncCustomSeed(this.fieldsSignal(), this.initialValuesSignal(), this.auth.user())
      return
    }
    // A provider's background validation must not cause an unhandled
    // rejection: render its auth state while useProfileForm reports mutation
    // failures.
    void this.authClient.validateSession?.().catch((_error) => {})
  }

  /** Applies the initial rest-prop state (hooks run on the mount passes). */
  ngAfterViewInit(): void {
    if (this.hasCustomFields()) return
    const name = this.nameField?.nativeElement.querySelector('input')
    if (name) this.nameReg.ref?.(name)
    this.resolveEmailControl()
    this.syncEmailAria(this.emailError())
  }

  /** Computes the root `<section>` class list. */
  protected rootClass(): string | null {
    return sectionRootClass(this.cm, this.variant ?? 'card', this.className) || null
  }

  /** Toggles the collapsible section state. */
  protected toggleOpen(): void {
    this.section.toggle(this.onOpenChange, this.openChange)
  }

  /**
   * Resets custom field baseline and draft values when the seeded values change.
   * @param fields - Current custom fields.
   * @param initialValues - Explicit initial values input.
   * @param user - Current signed-in user.
   */
  private syncCustomSeed(
    fields: readonly AccountField[] | undefined,
    initialValues: Record<string, string> | undefined,
    user: UserProfile | null | undefined,
  ): void {
    if (!fields || fields.length === 0) return
    const seeded = seedFieldValues(fields, initialValues, user)
    const key = JSON.stringify(seeded)
    if (key === this.lastSeedKey) return
    this.lastSeedKey = key
    this.customBaseline.set(seeded)
    this.customValues.set(seeded)
  }

  /**
   * Returns the DOM id for one custom field input.
   * @param field - The field definition.
   * @returns The input id.
   */
  protected customFieldId(field: AccountField): string {
    return `settings-field-${field.name}`
  }

  /**
   * Returns the DOM id for one custom field's error message.
   * @param field - The field definition.
   * @returns The error element id.
   */
  protected customFieldErrorId(field: AccountField): string {
    return `settings-field-${field.name}-error`
  }

  /**
   * Reads the validation error for one custom field.
   * @param field - The field definition.
   * @returns The error string, or undefined when valid.
   */
  protected customFieldError(field: AccountField): string | undefined {
    return this.customFieldErrors()[field.name]
  }

  /**
   * Handles input edits for one custom field.
   * @param field - The edited field.
   * @param event - The native input event re-emitted by the UI Input.
   */
  protected customFieldChange(field: AccountField, event: Event): void {
    const target = event.target as { value?: unknown } | null
    const next = target && typeof target.value === 'string' ? target.value : ''
    this.customValues.update((prev) => ({ ...prev, [field.name]: next }))
    this.customSaved.set(false)
    if (this.customFieldErrors()[field.name]) {
      this.customFieldErrors.update((prev) => {
        const copy = { ...prev }
        delete copy[field.name]
        return copy
      })
    }
  }

  /**
   * Submits the custom-fields form.
   * @param event - The native submit event.
   */
  protected submitCustomForm(event: Event): void {
    event.preventDefault()
    void this.triggerCustomSave()
  }

  /**
   * Validates all custom fields against required, email, and custom validators.
   * @returns True when all fields are valid.
   */
  private validateAllCustom(): boolean {
    const fields = this.activeFields()
    const normalized = this.normalizedCustomValues()
    const nextErrors: Record<string, string> = {}
    for (const field of fields) {
      const value = normalized[field.name]
      if (field.required && !value) {
        nextErrors[field.name] = this.t(
          'settings.fieldRequired',
          { field: field.label },
          { defaultValue: '{{field}} is required.' },
        )
        continue
      }
      if (field.type === 'email' && value && !SIMPLE_EMAIL_RE.test(value)) {
        nextErrors[field.name] = this.t('settings.invalidEmail', undefined, {
          defaultValue: 'Enter a valid email address.',
        })
        continue
      }
      if (field.validate) {
        const msg = field.validate(value, normalized)
        if (msg) nextErrors[field.name] = msg
      }
    }
    this.customFieldErrors.set(nextErrors)
    return Object.keys(nextErrors).length === 0
  }

  /**
   * Persists custom field changes (with optional re-authentication credentials).
   * @param patch - Trimmed field values to submit.
   * @param extra - Optional re-auth credentials merged into the payload.
   * @returns True when the save succeeded.
   */
  private async executeCustomSave(
    patch: Record<string, string>,
    extra?: Record<string, unknown>,
  ): Promise<boolean> {
    this.customSaving.set(true)
    this.customSaveError.set('')
    this.customSaved.set(false)
    const payload: Record<string, unknown> = { ...patch, ...(extra ?? {}) }
    try {
      if (this.onSave) {
        await this.onSave(payload)
      } else {
        const userId = this.auth.user()?.id
        if (userId) await this.http.patch(`/api/users/${userId}`, payload)
      }
      this.customBaseline.set(patch)
      this.customValues.set(patch)
      this.customSaved.set(true)
      return true
    } catch (err) {
      const message =
        serverErrorMessage(err) ??
        (err instanceof Error ? err.message : null) ??
        this.t('settings.failedToUpdateProfile', undefined, {
          defaultValue: 'Failed to update profile',
        })
      if (extra) {
        this.reauthError.set(message)
      } else {
        this.customSaveError.set(message)
      }
      return false
    } finally {
      this.customSaving.set(false)
    }
  }

  /** Validates and saves custom fields, triggering re-auth when sensitive fields changed. */
  private async triggerCustomSave(): Promise<void> {
    if (!this.customDirty() || this.customSaving()) return
    if (!this.validateAllCustom()) return
    this.customSaveError.set('')

    const fields = this.activeFields()
    const normalized = this.normalizedCustomValues()
    const baseline = this.customBaseline()
    const changedSensitive = fields
      .filter(
        (field) =>
          field.sensitive && normalized[field.name] !== (baseline[field.name] ?? '').trim(),
      )
      .map((field) => field.name)

    if (changedSensitive.length > 0) {
      if (this.onReauth) {
        this.customSaving.set(true)
        try {
          const credentials = await this.onReauth(changedSensitive, normalized)
          if (credentials === null) return
          await this.executeCustomSave(normalized, credentials)
        } catch (err) {
          this.customSaveError.set(
            serverErrorMessage(err) ??
              (err instanceof Error ? err.message : null) ??
              this.t('settings.failedToUpdateProfile', undefined, {
                defaultValue: 'Failed to update profile',
              }),
          )
        } finally {
          this.customSaving.set(false)
        }
        return
      }
      this.reauthPassword.set('')
      this.reauthCode.set('')
      this.reauthError.set('')
      this.pendingSensitivePatch.set(normalized)
      return
    }

    await this.executeCustomSave(normalized)
  }

  /** Closes the built-in identity-confirmation modal and clears its inputs. */
  protected closeReauthModal(): void {
    this.pendingSensitivePatch.set(null)
    this.reauthPassword.set('')
    this.reauthCode.set('')
    this.reauthError.set('')
  }

  /**
   * Submits the built-in identity-confirmation modal and completes the pending save.
   * @param event - The native submit event.
   */
  protected async confirmReauth(event: Event): Promise<void> {
    event.preventDefault()
    const pending = this.pendingSensitivePatch()
    if (!pending || this.reauthBusy()) return
    if (!this.reauthPassword()) {
      this.reauthError.set(
        this.t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    const code = this.reauthCode().trim()
    if (this.reauthTwoFactor && !code) {
      this.reauthError.set(
        this.t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    this.reauthError.set('')
    this.reauthBusy.set(true)
    try {
      const ok = await this.executeCustomSave(pending, {
        currentPassword: this.reauthPassword(),
        ...(this.reauthTwoFactor ? { twoFactorCode: code } : {}),
      })
      if (ok) {
        this.pendingSensitivePatch.set(null)
        this.reauthPassword.set('')
        this.reauthCode.set('')
      }
    } finally {
      this.reauthBusy.set(false)
    }
  }

  /**
   * Forwards the field's `change` (React's text-input onChange).
   * @param event - The native input event the UI Input re-emitted.
   */
  protected nameChange(event: Event): void {
    this.nameReg.onChange(event)
  }

  /**
   * Forwards the field's `change` (React's text-input onChange).
   * @param event - The native input event the UI Input re-emitted.
   */
  protected emailChange(event: Event): void {
    this.emailReg.onChange(event)
  }

  /**
   * Submits the form (React's `profile.formProps` onSubmit).
   * @param event - The native submit event.
   */
  protected submitForm(event: Event): void {
    this.profile.formProps.onSubmit(event)
  }

  /**
   * Saves on blur, exactly React's per-input `saveOnBlur`: the field's
   * registration blur first (touch + field validation), then the profile
   * submit.
   * @param event - The bubbling focusout from one of the two inputs.
   */
  protected saveOnFormBlur(event: FocusEvent): void {
    const id = (event.target as HTMLElement | null)?.id
    if (id === 'settings-name') this.saveOnBlur(this.nameReg)
    else if (id === 'settings-email') this.saveOnBlur(this.emailReg)
  }

  /**
   * React's `saveOnBlur` wrapper: one blur, then one submit.
   * @param registration - The blurred field's registration.
   */
  private saveOnBlur(registration: { onBlur: () => void }): void {
    registration.onBlur()
    void this.profile.submit()
  }

  /**
   * Looks the native email control up inside the UI `Input`'s host and
   * registers it as the field ref (React's spread `ref`, so a failed submit
   * focuses the first invalid field).
   */
  private resolveEmailControl(): void {
    this.emailControl =
      (this.emailField?.nativeElement.querySelector('input') as HTMLInputElement | null) ?? null
    this.emailReg.ref?.(this.emailControl)
  }

  /**
   * Applies React's rest-prop state for one error value: `aria-invalid` is
   * `"true"` while invalid and `"false"` while valid; `aria-describedby` is set
   * while invalid and removed while valid.
   * @param error - The field's validation message, or null.
   */
  private syncEmailAria(error: string | null): void {
    if (this.hasCustomFields()) return
    this.resolveEmailControl()
    const control = this.emailControl
    if (!control) return
    if (error) {
      control.setAttribute('aria-invalid', 'true')
      control.setAttribute('aria-describedby', 'settings-email-error')
    } else {
      control.setAttribute('aria-invalid', 'false')
      control.removeAttribute('aria-describedby')
    }
  }
}

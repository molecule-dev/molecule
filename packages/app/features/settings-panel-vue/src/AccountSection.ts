/**
 * Vue account settings section: name/email fields over the shared profile
 * form lifecycle.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `AccountSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import {
  type ComponentPublicInstance,
  computed,
  defineComponent,
  h,
  onMounted,
  type PropType,
  type Ref,
  ref,
  type VNodeChild,
  watch,
} from 'vue'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Input, Modal, Spinner } from '@molecule/app-ui-vue'
import {
  toChildArray,
  useAuth,
  useAuthClient,
  useHttpClient,
  useProfileForm,
  useTranslation,
} from '@molecule/app-vue'

import { SettingsSectionFrame } from './sectionFrame.js'
import type { AccountSectionProps } from './types.js'

/** The account section's controlled values. */
export interface AccountValues {
  name: string
  email: string
}

/** One configurable field rendered by {@link AccountSection} when `fields` is provided. */
export interface AccountField {
  /** Property key in the user profile and save payload (for example `'firstName'` or `'backupEmail'`). */
  name: string
  /** Visible input label. */
  label: string
  /** HTML input type. Defaults to `'text'`. */
  type?: 'text' | 'email' | 'tel' | 'url'
  /** HTML `autocomplete` hint. */
  autoComplete?: string
  /** Optional `maxLength` constraint. */
  maxLength?: number
  /** Whether a non-empty value is required before saving. */
  required?: boolean
  /**
   * Mark this field as sensitive: changing it triggers `onReauth` (or the
   * built-in Confirm Identity modal) before submitting the save payload.
   */
  sensitive?: boolean
  /** Optional field validator returning an error message string, or null/undefined when valid. */
  validate?: (value: string, values: Record<string, string>) => string | null | undefined
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Reads the string value from an input change event.
 *
 * @param event - The DOM change/input event.
 * @returns The target's string value, or an empty string.
 */
function readInputValue(event: Event): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Seeds initial custom-field values from explicit `initialValues` or the signed-in user record.
 *
 * @param fields - Configured field definitions.
 * @param initialValues - Optional explicit initial values.
 * @param user - Current signed-in user profile.
 * @returns Map of field name to initial string value.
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

/** Renders configurable profile fields with validation, save feedback, and sensitive-field re-auth. */
const CustomAccountFieldsSection = defineComponent({
  name: 'CustomAccountFieldsSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    fields: {
      type: Array as PropType<readonly AccountField[]>,
      required: true,
    },
    initialValues: Object as PropType<Record<string, string>>,
    saveMode: {
      type: String as PropType<'blur' | 'submit'>,
      default: 'submit',
    },
    onSave: Function as PropType<AccountSectionProps['onSave']>,
    onReauth: Function as PropType<AccountSectionProps['onReauth']>,
    reauthTwoFactor: Boolean,
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const { user } = useAuth<UserProfile>()
    const http = useHttpClient()

    const seeded = computed(() => seedFieldValues(props.fields, props.initialValues, user.value))
    const baseline: Ref<Record<string, string>> = ref({ ...seeded.value })
    const values: Ref<Record<string, string>> = ref({ ...seeded.value })
    const fieldErrors: Ref<Record<string, string>> = ref({})
    const saveError: Ref<string> = ref('')
    const saving: Ref<boolean> = ref(false)
    const saved: Ref<boolean> = ref(false)

    const pendingSensitivePatch: Ref<Record<string, string> | null> = ref(null)
    const reauthPassword: Ref<string> = ref('')
    const reauthCode: Ref<string> = ref('')
    const reauthError: Ref<string> = ref('')
    const reauthBusy: Ref<boolean> = ref(false)

    watch(
      () => JSON.stringify(seeded.value),
      () => {
        baseline.value = { ...seeded.value }
        values.value = { ...seeded.value }
      },
    )

    const normalizedValues = computed(() => {
      const out: Record<string, string> = {}
      for (const field of props.fields) {
        out[field.name] = (values.value[field.name] ?? '').trim()
      }
      return out
    })

    const dirty = computed(() =>
      props.fields.some(
        (field) => normalizedValues.value[field.name] !== (baseline.value[field.name] ?? '').trim(),
      ),
    )

    /**
     * Validates all configured fields and records any inline errors.
     *
     * @returns True when every field is valid.
     */
    const validateAll = (): boolean => {
      const nextErrors: Record<string, string> = {}
      for (const field of props.fields) {
        const value = normalizedValues.value[field.name]
        if (field.required && !value) {
          nextErrors[field.name] = t(
            'settings.fieldRequired',
            { field: field.label },
            { defaultValue: '{{field}} is required.' },
          )
          continue
        }
        if (field.type === 'email' && value && !SIMPLE_EMAIL_RE.test(value)) {
          nextErrors[field.name] = t('settings.invalidEmail', undefined, {
            defaultValue: 'Enter a valid email address.',
          })
          continue
        }
        if (field.validate) {
          const msg = field.validate(value, normalizedValues.value)
          if (msg) nextErrors[field.name] = msg
        }
      }
      fieldErrors.value = nextErrors
      return Object.keys(nextErrors).length === 0
    }

    /**
     * Persists a validated patch (plus optional re-auth credentials).
     *
     * @param patch - Normalized field values.
     * @param extra - Optional re-auth credentials merged into the payload.
     * @returns True if the save succeeded.
     */
    const executeSave = async (
      patch: Record<string, string>,
      extra?: Record<string, unknown>,
    ): Promise<boolean> => {
      saving.value = true
      saveError.value = ''
      saved.value = false
      const payload: Record<string, unknown> = { ...patch, ...(extra ?? {}) }
      try {
        if (props.onSave) {
          await props.onSave(payload)
        } else if (user.value?.id) {
          await http.patch(`/api/users/${user.value.id}`, payload)
        }
        baseline.value = patch
        values.value = patch
        saved.value = true
        return true
      } catch (err) {
        const message =
          serverErrorMessage(err) ??
          (err instanceof Error ? err.message : null) ??
          t('settings.failedToUpdateProfile', undefined, {
            defaultValue: 'Failed to update profile',
          })
        if (extra) {
          reauthError.value = message
        } else {
          saveError.value = message
        }
        return false
      } finally {
        saving.value = false
      }
    }

    /** Validates and saves, invoking `onReauth` or opening the Confirm Identity modal if sensitive fields changed. */
    const triggerSave = async (): Promise<void> => {
      if (!dirty.value || saving.value) return
      if (!validateAll()) return
      saveError.value = ''

      const changedSensitive = props.fields
        .filter(
          (field) =>
            field.sensitive &&
            normalizedValues.value[field.name] !== (baseline.value[field.name] ?? '').trim(),
        )
        .map((field) => field.name)

      if (changedSensitive.length > 0) {
        if (props.onReauth) {
          saving.value = true
          try {
            const credentials = await props.onReauth(changedSensitive, normalizedValues.value)
            if (credentials === null) return
            await executeSave(normalizedValues.value, credentials)
          } catch (err) {
            saveError.value =
              serverErrorMessage(err) ??
              (err instanceof Error ? err.message : null) ??
              t('settings.failedToUpdateProfile', undefined, {
                defaultValue: 'Failed to update profile',
              })
          } finally {
            saving.value = false
          }
          return
        }
        reauthPassword.value = ''
        reauthCode.value = ''
        reauthError.value = ''
        pendingSensitivePatch.value = normalizedValues.value
        return
      }

      await executeSave(normalizedValues.value)
    }

    /**
     * Submits the built-in Confirm Identity modal.
     *
     * @param event - Native form submit event.
     */
    const handleConfirmReauth = async (event: Event): Promise<void> => {
      event.preventDefault()
      if (!pendingSensitivePatch.value || reauthBusy.value) return
      if (!reauthPassword.value) {
        reauthError.value = t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        })
        return
      }
      const code = reauthCode.value.trim()
      if (props.reauthTwoFactor && !code) {
        reauthError.value = t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        })
        return
      }
      reauthError.value = ''
      reauthBusy.value = true
      try {
        const ok = await executeSave(pendingSensitivePatch.value, {
          currentPassword: reauthPassword.value,
          ...(props.reauthTwoFactor ? { twoFactorCode: code } : {}),
        })
        if (ok) {
          pendingSensitivePatch.value = null
          reauthPassword.value = ''
          reauthCode.value = ''
        }
      } finally {
        reauthBusy.value = false
      }
    }

    return (): VNodeChild => {
      const extraChildren = toChildArray(slots.default ? slots.default() : props.children)
      return [
        h(
          SettingsSectionFrame,
          {
            title: t('settings.account', undefined, { defaultValue: 'Account' }),
            headerAddon: saving.value ? h(Spinner, { size: 'xs' }) : undefined,
            className: props.className,
            dataMolId: props.dataMolId,
            variant: props.variant,
            collapsible: props.collapsible,
            defaultOpen: props.defaultOpen,
            open: props.open,
            onOpenChange: props.onOpenChange,
            summary: props.summary,
          },
          {
            default: () => [
              h(
                'form',
                {
                  novalidate: true,
                  onSubmit: (event: Event) => {
                    event.preventDefault()
                    void triggerSave()
                  },
                  class: cm.stack(3),
                },
                [
                  ...props.fields.map((field) => {
                    const fieldError = fieldErrors.value[field.name]
                    const inputId = `settings-field-${field.name}`
                    const errId = `${inputId}-error`
                    return h('div', { key: field.name }, [
                      h(Input, {
                        id: inputId,
                        label: field.label,
                        type: field.type ?? 'text',
                        value: values.value[field.name] ?? '',
                        onChange: (event: Event) => {
                          const next = readInputValue(event)
                          values.value = { ...values.value, [field.name]: next }
                          saved.value = false
                          if (fieldErrors.value[field.name]) {
                            const copy = { ...fieldErrors.value }
                            delete copy[field.name]
                            fieldErrors.value = copy
                          }
                        },
                        onBlur: props.saveMode === 'blur' ? () => void triggerSave() : undefined,
                        autoComplete: field.autoComplete,
                        maxLength: field.maxLength,
                        required: field.required,
                        size: 'sm',
                        'aria-invalid': fieldError ? true : undefined,
                        'aria-describedby': fieldError ? errId : undefined,
                        'data-mol-id': `account-field-${field.name}`,
                      }),
                      fieldError
                        ? h(
                            'p',
                            {
                              id: errId,
                              role: 'alert',
                              class: cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2)),
                            },
                            [fieldError],
                          )
                        : null,
                    ])
                  }),
                  saveError.value
                    ? h(
                        'p',
                        {
                          role: 'alert',
                          class: cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2)),
                        },
                        [saveError.value],
                      )
                    : null,
                  ...(props.saveMode === 'submit'
                    ? [
                        h('div', [
                          h(
                            Button,
                            {
                              type: 'submit',
                              size: 'sm',
                              disabled: !dirty.value || saving.value,
                              'data-mol-id': 'account-save',
                            },
                            () => [
                              saving.value
                                ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
                                : saved.value
                                  ? t('settings.saved', undefined, { defaultValue: 'Saved' })
                                  : t('settings.save', undefined, { defaultValue: 'Save' }),
                            ],
                          ),
                        ]),
                      ]
                    : []),
                ],
              ),
              ...(extraChildren.length > 0
                ? [h('div', { class: cm.sp('mt', 3) }, extraChildren)]
                : []),
            ],
          },
        ),
        h(
          Modal,
          {
            open: pendingSensitivePatch.value !== null,
            onClose: () => {
              pendingSensitivePatch.value = null
              reauthPassword.value = ''
              reauthCode.value = ''
              reauthError.value = ''
            },
            title: t('settings.reauthTitle', undefined, { defaultValue: 'Confirm your identity' }),
          },
          {
            default: () => [
              reauthError.value
                ? h(Alert, { status: 'error', className: cm.sp('mb', 4) }, () => [
                    reauthError.value,
                  ])
                : null,
              h('form', { novalidate: true, onSubmit: handleConfirmReauth, class: cm.stack(4) }, [
                h('div', [
                  h(Input, {
                    id: 'account-reauth-password',
                    label: t('settings.twoFactorPassword', undefined, {
                      defaultValue: 'Current password',
                    }),
                    type: 'password',
                    value: reauthPassword.value,
                    onChange: (event: Event) => (reauthPassword.value = readInputValue(event)),
                    autoComplete: 'current-password',
                    required: true,
                    'data-mol-id': 'account-reauth-password',
                  }),
                ]),
                ...(props.reauthTwoFactor
                  ? [
                      h('div', [
                        h(Input, {
                          id: 'account-reauth-two-factor',
                          label: t('settings.twoFactorCode', undefined, {
                            defaultValue: 'Authentication code',
                          }),
                          type: 'text',
                          value: reauthCode.value,
                          onChange: (event: Event) => (reauthCode.value = readInputValue(event)),
                          autoComplete: 'one-time-code',
                          required: true,
                          'data-mol-id': 'account-reauth-two-factor',
                        }),
                      ]),
                    ]
                  : []),
                h(
                  Button,
                  {
                    type: 'submit',
                    fullWidth: true,
                    loading: reauthBusy.value,
                    'data-mol-id': 'account-reauth-confirm',
                  },
                  () => [t('settings.confirm', undefined, { defaultValue: 'Confirm' })],
                ),
              ]),
            ],
          },
        ),
      ]
    }
  },
})

/** Default name/email auto-saving section using `useProfileForm`. */
const DefaultAccountSection = defineComponent({
  name: 'DefaultAccountSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    showName: { type: Boolean, default: true },
    showEmail: { type: Boolean, default: true },
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const authClient = useAuthClient<UserProfile>()
    const profile = useProfileForm<UserProfile, AccountValues>({
      defaultValues: { name: '', email: '' },
      toValues: (user) => ({ name: user.name ?? '', email: user.email ?? '' }),
      toPatch: ({ name, email }) => ({
        ...(props.showName && name !== undefined ? { name } : {}),
        ...(props.showEmail && email ? { email } : {}),
      }),
    })

    onMounted(() => {
      // The auth client owns the route, response mapping and stale-read guards.
      // An older account read must not publish over a save or a different session.
      void authClient.validateSession?.().catch((_error) => {
        // A provider's background validation must not cause an unhandled rejection:
        // render its auth state while useProfileForm reports mutation failures.
      })
    })

    /**
     * Wraps a field's blur handler so the form saves after the field marks
     * itself touched — the same save-on-blur React's version wires.
     *
     * @param onBlur - The registered field's blur handler.
     * @returns A blur handler that saves the form.
     */
    const saveOnBlur =
      (onBlur: () => void): (() => void) =>
      () => {
        onBlur()
        void profile.submit()
      }

    // React's Input forwards the registration's element ref, which the form
    // controller stores for `shouldFocusError` (a failed submit focuses the
    // first field with an error). The Vue Input exposes that same native
    // field as `$el` (the kit's `useElementRef`), so a stable per-field ref
    // forwards it to the CURRENT registration.
    type RegisteredField = ReturnType<typeof profile.register>
    const registrations: { name?: RegisteredField; email?: RegisteredField } = {}

    /**
     * Builds a stable component ref that forwards the Input's native field
     * element to the registration captured at the latest render.
     *
     * @param field - Which field's registration to forward to.
     * @returns The component ref callback.
     */
    const fieldRef =
      (field: 'name' | 'email') =>
      (instance: Element | ComponentPublicInstance | null): void => {
        const field$el: unknown =
          instance === null || instance instanceof Element ? null : instance.$el
        registrations[field]?.ref?.(field$el instanceof HTMLElement ? field$el : null)
      }
    const nameFieldRef = fieldRef('name')
    const emailFieldRef = fieldRef('email')

    return (): VNodeChild => {
      // The subscription snapshot makes the render reactive to every form
      // state change (values, errors, submit flag), like React's re-render.
      void profile.formState.value
      const name = profile.register('name')
      const email = profile.register('email', { email: props.showEmail })
      registrations.name = name
      registrations.email = email
      const emailError = profile.getError('email')
      const saveError = profile.error.value
        ? h('p', { role: 'alert', class: cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1)) }, [
            profile.error.value instanceof Error
              ? profile.error.value.message
              : t('settings.failedToUpdateProfile', undefined, {
                  defaultValue: 'Failed to update profile',
                }),
          ])
        : null

      return h(
        SettingsSectionFrame,
        {
          title: t('settings.account', undefined, { defaultValue: 'Account' }),
          headerAddon: profile.isSubmitting.value ? h(Spinner, { size: 'xs' }) : undefined,
          className: props.className,
          dataMolId: props.dataMolId,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary: props.summary,
        },
        {
          default: () => [
            props.showName || props.showEmail
              ? h('form', { ...profile.formProps, class: cm.stack(3) }, [
                  props.showName
                    ? h('div', [
                        h(Input, {
                          ref: nameFieldRef,
                          name: name.name,
                          value: name.value,
                          onChange: name.onChange,
                          onBlur: saveOnBlur(name.onBlur),
                          id: 'settings-name',
                          label: t('settings.name', undefined, { defaultValue: 'Name' }),
                          type: 'text',
                          autoComplete: 'name',
                          size: 'sm',
                        }),
                      ])
                    : null,
                  props.showEmail
                    ? h('div', [
                        h(Input, {
                          ref: emailFieldRef,
                          name: email.name,
                          value: email.value,
                          onChange: email.onChange,
                          onBlur: saveOnBlur(email.onBlur),
                          id: 'settings-email',
                          label: t('settings.email', undefined, { defaultValue: 'Email' }),
                          type: 'email',
                          autoComplete: 'email',
                          size: 'sm',
                          'aria-invalid': emailError ? true : undefined,
                          'aria-describedby': emailError ? 'settings-email-error' : undefined,
                        }),
                        emailError
                          ? h(
                              'p',
                              {
                                id: 'settings-email-error',
                                role: 'alert',
                                class: cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1)),
                              },
                              [emailError],
                            )
                          : null,
                        saveError,
                      ])
                    : saveError,
                ])
              : saveError,
            ...toChildArray(slots.default ? slots.default() : props.children),
          ],
        },
      )
    }
  },
})

/**
 * Account fields over the shared profile lifecycle. Background validation uses
 * the auth client's configured route, mapping and session ownership guards.
 *
 * `UserProfile.email` is optional (phone/handle accounts have none), so email is
 * validated only when non-empty and a blank email is never sent: clearing the
 * field leaves the stored address untouched, and a name-only account can still
 * save its name.
 *
 * Pass `fields` to configure custom profile inputs (such as first/last name or
 * a backup email marked `sensitive: true` for re-authentication) without
 * reimplementing the section wrapper or save/re-auth flow.
 *
 * @returns The account settings section component.
 */
export const AccountSection = defineComponent({
  name: 'AccountSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    showName: { type: Boolean, default: true },
    showEmail: { type: Boolean, default: true },
    fields: Array as PropType<readonly AccountField[]>,
    initialValues: Object as PropType<Record<string, string>>,
    saveMode: {
      type: String as PropType<'blur' | 'submit'>,
      default: 'submit',
    },
    onSave: Function as PropType<AccountSectionProps['onSave']>,
    onReauth: Function as PropType<AccountSectionProps['onReauth']>,
    reauthTwoFactor: Boolean,
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    return (): VNodeChild => {
      const forwardedSlots = slots.default ? { default: slots.default } : undefined
      if (props.fields && props.fields.length > 0) {
        return h(
          CustomAccountFieldsSection,
          {
            fields: props.fields,
            initialValues: props.initialValues,
            saveMode: props.saveMode,
            onSave: props.onSave,
            onReauth: props.onReauth,
            reauthTwoFactor: props.reauthTwoFactor,
            dataMolId: props.dataMolId,
            className: props.className,
            children: props.children,
            variant: props.variant,
            collapsible: props.collapsible,
            defaultOpen: props.defaultOpen,
            open: props.open,
            onOpenChange: props.onOpenChange,
            summary: props.summary,
          },
          forwardedSlots,
        )
      }
      return h(
        DefaultAccountSection,
        {
          showName: props.showName,
          showEmail: props.showEmail,
          dataMolId: props.dataMolId,
          className: props.className,
          children: props.children,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary: props.summary,
        },
        forwardedSlots,
      )
    }
  },
})

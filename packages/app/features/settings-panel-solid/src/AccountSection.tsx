/**
 * The account section.
 *
 * @module
 */

import { createEffect, createMemo, createSignal, For, type JSX, onMount, Show } from 'solid-js'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import {
  PresentWhileNode,
  useAuth,
  useAuthClient,
  useHttpClient,
  useProfileForm,
  useTranslation,
} from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Button, Input, Modal, Spinner } from '@molecule/app-ui-solid'

import { SettingsSectionFrame } from './sectionFrame.jsx'
import type { AccountField, AccountSectionProps, SettingsSectionCollapsibleProps } from './types.js'

/** The profile values `AccountSection` edits (its controlled form fields). */
export interface AccountValues {
  name: string
  email: string
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Seeds initial custom-field values from explicit `initialValues` or the signed-in user record.
 *
 * @param fields - Field descriptors to seed.
 * @param initialValues - Optional explicit starting values.
 * @param user - Currently signed-in user profile, if any.
 * @returns Initial field values keyed by `field.name`.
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
 * Renders configurable profile fields with validation, save feedback, and sensitive-field re-auth.
 *
 * @param props - Custom fields, save mode, re-auth hook, children, and styling.
 * @returns The configurable account fields section.
 */
function CustomAccountFieldsSection(
  props: {
    fields: readonly AccountField[]
    initialValues?: Record<string, string>
    saveMode?: 'blur' | 'submit'
    onSave?: (patch: Record<string, unknown>) => void | Promise<void>
    onReauth?: AccountSectionProps['onReauth']
    reauthTwoFactor?: boolean
    dataMolId?: string
    children?: JSX.Element
    className?: string
  } & SettingsSectionCollapsibleProps,
): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()
  const http = useHttpClient()

  const saveMode = (): 'blur' | 'submit' => props.saveMode ?? 'submit'
  const seeded = createMemo(() => seedFieldValues(props.fields, props.initialValues, user()))
  const seedKey = createMemo(() => JSON.stringify(seeded()))

  const [baseline, setBaseline] = createSignal<Record<string, string>>(seeded())
  const [values, setValues] = createSignal<Record<string, string>>(seeded())
  const [fieldErrors, setFieldErrors] = createSignal<Record<string, string>>({})
  const [saveError, setSaveError] = createSignal('')
  const [saving, setSaving] = createSignal(false)
  const [saved, setSaved] = createSignal(false)

  const [pendingSensitivePatch, setPendingSensitivePatch] = createSignal<Record<
    string,
    string
  > | null>(null)
  const [reauthPassword, setReauthPassword] = createSignal('')
  const [reauthCode, setReauthCode] = createSignal('')
  const [reauthError, setReauthError] = createSignal('')
  const [reauthBusy, setReauthBusy] = createSignal(false)

  let prevSeedKey = seedKey()
  createEffect(() => {
    const nextKey = seedKey()
    if (nextKey === prevSeedKey) return
    prevSeedKey = nextKey
    const nextSeeded = seeded()
    setBaseline(nextSeeded)
    setValues(nextSeeded)
  })

  const normalizedValues = createMemo(() => {
    const current = values()
    const out: Record<string, string> = {}
    for (const field of props.fields) out[field.name] = (current[field.name] ?? '').trim()
    return out
  })

  const dirty = createMemo(() => {
    const normalized = normalizedValues()
    const base = baseline()
    return props.fields.some((field) => normalized[field.name] !== (base[field.name] ?? '').trim())
  })

  const validateAll = (): boolean => {
    const normalized = normalizedValues()
    const nextErrors: Record<string, string> = {}
    for (const field of props.fields) {
      const value = normalized[field.name]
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
        const msg = field.validate(value, normalized)
        if (msg) nextErrors[field.name] = msg
      }
    }
    setFieldErrors(nextErrors)
    return Object.keys(nextErrors).length === 0
  }

  const executeSave = async (
    patch: Record<string, string>,
    extra?: Record<string, unknown>,
  ): Promise<boolean> => {
    setSaving(true)
    setSaveError('')
    setSaved(false)
    const payload: Record<string, unknown> = { ...patch, ...(extra ?? {}) }
    try {
      if (props.onSave) {
        await props.onSave(payload)
      } else if (user()?.id) {
        await http.patch(`/api/users/${user()!.id}`, payload)
      }
      setBaseline(patch)
      setValues(patch)
      setSaved(true)
      return true
    } catch (err) {
      const message =
        serverErrorMessage(err) ??
        (err instanceof Error ? err.message : null) ??
        t('settings.failedToUpdateProfile', undefined, {
          defaultValue: 'Failed to update profile',
        })
      if (extra) {
        setReauthError(message)
      } else {
        setSaveError(message)
      }
      return false
    } finally {
      setSaving(false)
    }
  }

  const triggerSave = async (): Promise<void> => {
    if (!dirty() || saving()) return
    if (!validateAll()) return
    setSaveError('')

    const normalized = normalizedValues()
    const base = baseline()
    const changedSensitive = props.fields
      .filter(
        (field) => field.sensitive && normalized[field.name] !== (base[field.name] ?? '').trim(),
      )
      .map((field) => field.name)

    if (changedSensitive.length > 0) {
      if (props.onReauth) {
        setSaving(true)
        try {
          const credentials = await props.onReauth(changedSensitive, normalized)
          if (credentials === null) return
          await executeSave(normalized, credentials)
        } catch (err) {
          setSaveError(
            serverErrorMessage(err) ??
              (err instanceof Error ? err.message : null) ??
              t('settings.failedToUpdateProfile', undefined, {
                defaultValue: 'Failed to update profile',
              }),
          )
        } finally {
          setSaving(false)
        }
        return
      }
      setReauthPassword('')
      setReauthCode('')
      setReauthError('')
      setPendingSensitivePatch(normalized)
      return
    }

    await executeSave(normalized)
  }

  const handleConfirmReauth = async (e: Event): Promise<void> => {
    e.preventDefault()
    const patch = pendingSensitivePatch()
    if (!patch || reauthBusy()) return
    if (!reauthPassword()) {
      setReauthError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    const code = reauthCode().trim()
    if (props.reauthTwoFactor && !code) {
      setReauthError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    setReauthError('')
    setReauthBusy(true)
    try {
      const ok = await executeSave(patch, {
        currentPassword: reauthPassword(),
        ...(props.reauthTwoFactor ? { twoFactorCode: code } : {}),
      })
      if (ok) {
        setPendingSensitivePatch(null)
        setReauthPassword('')
        setReauthCode('')
      }
    } finally {
      setReauthBusy(false)
    }
  }

  const bindControlledValue =
    (readValue: () => string): ((node: HTMLElement | null) => void) =>
    (node) => {
      const input = node as HTMLInputElement | null
      createEffect(() => {
        const next = readValue()
        if (input && input.value !== next) input.value = next
      })
    }

  return (
    <>
      <SettingsSectionFrame
        title={t('settings.account', undefined, { defaultValue: 'Account' })}
        headerAddon={saving() ? <Spinner size="xs" /> : undefined}
        className={props.className}
        dataMolId={props.dataMolId}
        variant={props.variant}
        collapsible={props.collapsible}
        defaultOpen={props.defaultOpen}
        open={props.open}
        onOpenChange={props.onOpenChange}
        summary={props.summary}
      >
        <form
          noValidate
          class={cm.stack(3)}
          onSubmit={(e) => {
            e.preventDefault()
            void triggerSave()
          }}
        >
          <For each={props.fields}>
            {(field) => {
              const fieldError = (): string | undefined => fieldErrors()[field.name]
              const inputId = `settings-field-${field.name}`
              const errId = `${inputId}-error`
              const fieldValue = (): string => values()[field.name] ?? ''
              return (
                <div>
                  <Input
                    id={inputId}
                    label={field.label}
                    type={field.type ?? 'text'}
                    value={fieldValue()}
                    onChange={(e) => {
                      const next = (e.target as HTMLInputElement).value
                      setValues((prev) => ({ ...prev, [field.name]: next }))
                      setSaved(false)
                      if (fieldErrors()[field.name]) {
                        setFieldErrors((prev) => {
                          const copy = { ...prev }
                          delete copy[field.name]
                          return copy
                        })
                      }
                    }}
                    onBlur={saveMode() === 'blur' ? () => void triggerSave() : undefined}
                    {...{ ref: bindControlledValue(fieldValue) }}
                    autoComplete={field.autoComplete}
                    maxLength={field.maxLength}
                    required={field.required}
                    size="sm"
                    aria-invalid={fieldError() ? true : undefined}
                    aria-describedby={fieldError() ? errId : undefined}
                    {...molIdProps(`account-field-${field.name}`)}
                  />
                  <Show when={fieldError()}>
                    <p
                      id={errId}
                      role="alert"
                      class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}
                    >
                      {fieldError()}
                    </p>
                  </Show>
                </div>
              )
            }}
          </For>
          <Show when={saveError()}>
            <p role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}>
              {saveError()}
            </p>
          </Show>
          <Show when={saveMode() === 'submit'}>
            <div>
              <Button
                type="submit"
                size="sm"
                disabled={!dirty() || saving()}
                {...molIdProps('account-save')}
              >
                {saving()
                  ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
                  : saved()
                    ? t('settings.saved', undefined, { defaultValue: 'Saved' })
                    : t('settings.save', undefined, { defaultValue: 'Save' })}
              </Button>
            </div>
          </Show>
        </form>
        <PresentWhileNode node={props.children}>
          {(content) => <div class={cm.sp('mt', 3)}>{content()}</div>}
        </PresentWhileNode>
      </SettingsSectionFrame>

      <Modal
        open={pendingSensitivePatch() !== null}
        onClose={() => {
          setPendingSensitivePatch(null)
          setReauthPassword('')
          setReauthCode('')
          setReauthError('')
        }}
        title={t('settings.reauthTitle', undefined, { defaultValue: 'Confirm your identity' })}
      >
        <Show when={reauthError()}>
          <Alert status="error" className={cm.sp('mb', 4)}>
            {reauthError()}
          </Alert>
        </Show>
        <form noValidate class={cm.stack(4)} onSubmit={(e) => void handleConfirmReauth(e)}>
          <div>
            <Input
              id="account-reauth-password"
              label={t('settings.twoFactorPassword', undefined, {
                defaultValue: 'Current password',
              })}
              type="password"
              value={reauthPassword()}
              onChange={(e) => setReauthPassword((e.target as HTMLInputElement).value)}
              autoComplete="current-password"
              required
              {...molIdProps('account-reauth-password')}
            />
          </div>
          <Show when={props.reauthTwoFactor}>
            <div>
              <Input
                id="account-reauth-two-factor"
                label={t('settings.twoFactorCode', undefined, {
                  defaultValue: 'Authentication code',
                })}
                type="text"
                value={reauthCode()}
                onChange={(e) => setReauthCode((e.target as HTMLInputElement).value)}
                autoComplete="one-time-code"
                required
                {...molIdProps('account-reauth-two-factor')}
              />
            </div>
          </Show>
          <Button
            type="submit"
            fullWidth
            loading={reauthBusy()}
            {...molIdProps('account-reauth-confirm')}
          >
            {t('settings.confirm', undefined, { defaultValue: 'Confirm' })}
          </Button>
        </form>
      </Modal>
    </>
  )
}

/**
 * Default name/email auto-saving section using `useProfileForm`.
 *
 * @param props - Field visibility, additional content, and styling.
 * @returns The default account settings section.
 */
function DefaultAccountSection(
  props: {
    showName?: boolean
    showEmail?: boolean
    dataMolId?: string
    children?: JSX.Element
    className?: string
  } & SettingsSectionCollapsibleProps,
): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const authClient = useAuthClient<UserProfile>()
  const profile = useProfileForm<UserProfile, AccountValues>({
    defaultValues: { name: '', email: '' },
    toValues: (user) => ({ name: user.name ?? '', email: user.email ?? '' }),
    toPatch: ({ name, email }) => ({
      ...(props.showName !== false && name !== undefined ? { name } : {}),
      ...(props.showEmail !== false && email ? { email } : {}),
    }),
  })

  onMount(() => {
    // The auth client owns the route, response mapping and stale-read guards.
    // An older account read must not publish over a save or a different session.
    void authClient.validateSession?.().catch((_error) => {
      // A provider's background validation must not cause an unhandled rejection:
      // render its auth state while useProfileForm reports mutation failures.
    })
  })

  const name = profile.register('name')
  const email = createMemo(() => profile.register('email', { email: props.showEmail !== false }))
  // The field's controlled value. `formState()` is the form's notification
  // stream as an accessor, so the input follows loads, saves and account
  // switches; the registration's own `value` is a one-time snapshot.
  const nameValue = (): string => profile.formState().values.name
  const emailValue = (): string => profile.formState().values.email
  // Same anchoring for the validation error: `getError` reads the controller
  // directly, so read the tracked state first to subscribe this expression.
  const emailError = (): string | undefined => {
    profile.formState()
    return profile.getError('email')
  }
  // The latest save failure: the Error's own message, or the shared fallback.
  const saveError = (): string => {
    const failure = profile.error()
    return failure instanceof Error
      ? failure.message
      : t('settings.failedToUpdateProfile', undefined, {
          defaultValue: 'Failed to update profile',
        })
  }
  const saveOnBlur =
    (onBlur: () => void): (() => void) =>
    () => {
      onBlur()
      void profile.submit()
    }

  // React's controlled input re-writes BOTH the attribute and the property on
  // every render, so a save that rewrites a field behind typed text also
  // replaces what the field shows. The Input's `attr:value` covers the
  // attribute; this helper covers the property. It keeps the registration's
  // ref (the form controller needs the element for validation focus) and adds
  // an effect that re-reads the tracked value, React's restore semantics.
  const bindInput = (
    field: { ref?: (element: HTMLElement | null) => void },
    value: () => string,
  ): ((node: HTMLElement | null) => void) => {
    let el: HTMLInputElement | undefined
    return (node) => {
      el = (node as HTMLInputElement | null) ?? undefined
      field.ref?.(node)
      createEffect(() => {
        const input = el
        const next = value()
        if (input && input.value !== next) input.value = next
      })
    }
  }
  const bindName = bindInput(name, nameValue)
  // The email field's validation state rides the same element: `aria-invalid` is
  // `"true"` while invalid and `"false"` while valid, matching React's Input,
  // and `aria-describedby` points at the error element only while invalid.
  const bindEmail = (node: HTMLElement | null): void => {
    bindInput(email(), emailValue)(node)
    const input = node as HTMLInputElement | null
    createEffect(() => {
      if (!input) return
      const error = emailError()
      if (error) {
        input.setAttribute('aria-invalid', 'true')
        input.setAttribute('aria-describedby', 'settings-email-error')
      } else {
        input.setAttribute('aria-invalid', 'false')
        input.removeAttribute('aria-describedby')
      }
    })
  }

  const saveErrorAlert = (): JSX.Element => (
    <Show when={profile.error()}>
      <p role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}>
        {saveError()}
      </p>
    </Show>
  )

  return (
    <SettingsSectionFrame
      title={t('settings.account', undefined, { defaultValue: 'Account' })}
      headerAddon={profile.isSubmitting() ? <Spinner size="xs" /> : undefined}
      className={props.className}
      dataMolId={props.dataMolId}
      variant={props.variant}
      collapsible={props.collapsible}
      defaultOpen={props.defaultOpen}
      open={props.open}
      onOpenChange={props.onOpenChange}
      summary={props.summary}
    >
      <Show
        when={props.showName !== false || props.showEmail !== false}
        fallback={saveErrorAlert()}
      >
        <form class={cm.stack(3)} onSubmit={profile.formProps.onSubmit}>
          <Show when={props.showName !== false}>
            <div>
              <Input
                value={nameValue()}
                name={name.name}
                onChange={name.onChange}
                onBlur={saveOnBlur(name.onBlur)}
                // `ref` is a forwarded prop here (the Input spreads its rest onto
                // the native input), not a component-level Solid ref, so it rides
                // a spread the way every forwarded attribute does.
                {...{ ref: bindName }}
                id="settings-name"
                label={t('settings.name', undefined, { defaultValue: 'Name' })}
                type="text"
                autoComplete="name"
                size="sm"
              />
            </div>
          </Show>
          <Show when={props.showEmail !== false} fallback={saveErrorAlert()}>
            <div>
              <Input
                value={emailValue()}
                name={email().name}
                onChange={(event) => email().onChange(event)}
                onBlur={saveOnBlur(() => email().onBlur())}
                {...{ ref: bindEmail }}
                id="settings-email"
                label={t('settings.email', undefined, { defaultValue: 'Email' })}
                type="email"
                autoComplete="email"
                size="sm"
              />
              <Show when={emailError()}>
                <p
                  id="settings-email-error"
                  role="alert"
                  class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}
                >
                  {emailError()}
                </p>
              </Show>
              {saveErrorAlert()}
            </div>
          </Show>
        </form>
      </Show>
      {props.children}
    </SettingsSectionFrame>
  )
}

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
 * @param props - Component props.
 * @returns The account settings section.
 */
export function AccountSection(props: AccountSectionProps = {}): JSX.Element {
  const customFields = (): readonly AccountField[] | undefined =>
    props.fields && props.fields.length > 0 ? props.fields : undefined

  return (
    <Show
      when={customFields()}
      fallback={
        <DefaultAccountSection
          showName={props.showName}
          showEmail={props.showEmail}
          dataMolId={props.dataMolId}
          className={props.className}
          variant={props.variant}
          collapsible={props.collapsible}
          defaultOpen={props.defaultOpen}
          open={props.open}
          onOpenChange={props.onOpenChange}
          summary={props.summary}
        >
          {props.children}
        </DefaultAccountSection>
      }
    >
      {(fields) => (
        <CustomAccountFieldsSection
          fields={fields()}
          initialValues={props.initialValues}
          saveMode={props.saveMode}
          onSave={props.onSave}
          onReauth={props.onReauth}
          reauthTwoFactor={props.reauthTwoFactor}
          dataMolId={props.dataMolId}
          className={props.className}
          variant={props.variant}
          collapsible={props.collapsible}
          defaultOpen={props.defaultOpen}
          open={props.open}
          onOpenChange={props.onOpenChange}
          summary={props.summary}
        >
          {props.children}
        </CustomAccountFieldsSection>
      )}
    </Show>
  )
}

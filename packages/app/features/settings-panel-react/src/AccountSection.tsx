import { type JSX, type ReactNode, useEffect, useMemo, useState } from 'react'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import {
  useAuth,
  useAuthClient,
  useHttpClient,
  useProfileForm,
  useTranslation,
} from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Alert, Button, Input, Modal, Spinner } from '@molecule/app-ui-react'
import { Box, FormArea, Text } from '@molecule/app-ui-react/elements'

import { SettingsSectionFrame } from './sectionFrame.js'
import type { SettingsSectionCollapsibleProps } from './SettingsSection.js'

/** The profile values `AccountSection` edits (its default controlled form fields). */
export type AccountValues = {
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

/** Props for {@link AccountSection}. */
export interface AccountSectionProps extends SettingsSectionCollapsibleProps {
  /** Show the built-in name field (ignored when `fields` is supplied). Defaults to true. */
  showName?: boolean
  /** Show the built-in email field (ignored when `fields` is supplied). Defaults to true. */
  showEmail?: boolean
  /**
   * Custom profile fields replacing the built-in name/email inputs while
   * participating in validation, save state, and sensitive-field re-authentication.
   */
  fields?: readonly AccountField[]
  /** Initial values for `fields` (falls back to matching string fields on `useAuth().user`). */
  initialValues?: Record<string, string>
  /**
   * When `fields` is provided, controls whether changes save on form submit
   * (`'submit'`, default) or on field blur (`'blur'`).
   */
  saveMode?: 'blur' | 'submit'
  /**
   * Custom save handler receiving the submitted field values (plus any
   * re-authentication credentials returned by `onReauth` or the built-in modal).
   */
  onSave?: (patch: Record<string, unknown>) => void | Promise<void>
  /**
   * Custom re-authentication hook invoked when any `sensitive: true` field
   * changes. Return `null` to cancel the save, or an object of credentials to
   * merge into the save payload.
   */
  onReauth?: (
    changedSensitiveFields: string[],
    patch: Record<string, string>,
  ) => Promise<Record<string, unknown> | null>
  /** Include a two-factor code field in the built-in re-authentication modal. Defaults to false. */
  reauthTwoFactor?: boolean
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Additional account settings displayed after the fields. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Reads the string value from a kit input event. */
function readInputValue(event: KitEvent): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/** Seeds initial custom-field values from explicit `initialValues` or the signed-in user record. */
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
function CustomAccountFieldsSection({
  fields,
  initialValues,
  saveMode = 'submit',
  onSave,
  onReauth,
  reauthTwoFactor = false,
  dataMolId,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: {
  fields: readonly AccountField[]
  initialValues?: Record<string, string>
  saveMode?: 'blur' | 'submit'
  onSave?: (patch: Record<string, unknown>) => void | Promise<void>
  onReauth?: AccountSectionProps['onReauth']
  reauthTwoFactor?: boolean
  dataMolId?: string
  children?: ReactNode
  className?: string
} & SettingsSectionCollapsibleProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()
  const http = useHttpClient()

  const seeded = useMemo(
    () => seedFieldValues(fields, initialValues, user),
    [fields, initialValues, user],
  )
  const [baseline, setBaseline] = useState<Record<string, string>>(seeded)
  const [values, setValues] = useState<Record<string, string>>(seeded)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const [pendingSensitivePatch, setPendingSensitivePatch] = useState<Record<string, string> | null>(
    null,
  )
  const [reauthPassword, setReauthPassword] = useState('')
  const [reauthCode, setReauthCode] = useState('')
  const [reauthError, setReauthError] = useState('')
  const [reauthBusy, setReauthBusy] = useState(false)

  const seedKey = JSON.stringify(seeded)
  useEffect(() => {
    setBaseline(seeded)
    setValues(seeded)
  }, [seedKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const normalizedValues = useMemo(() => {
    const out: Record<string, string> = {}
    for (const field of fields) out[field.name] = (values[field.name] ?? '').trim()
    return out
  }, [fields, values])

  const dirty = fields.some(
    (field) => normalizedValues[field.name] !== (baseline[field.name] ?? '').trim(),
  )

  const validateAll = (): boolean => {
    const nextErrors: Record<string, string> = {}
    for (const field of fields) {
      const value = normalizedValues[field.name]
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
        const msg = field.validate(value, normalizedValues)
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
      if (onSave) {
        await onSave(payload)
      } else if (user?.id) {
        await http.patch(`/api/users/${user.id}`, payload)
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
    if (!dirty || saving) return
    if (!validateAll()) return
    setSaveError('')

    const changedSensitive = fields
      .filter(
        (field) =>
          field.sensitive && normalizedValues[field.name] !== (baseline[field.name] ?? '').trim(),
      )
      .map((field) => field.name)

    if (changedSensitive.length > 0) {
      if (onReauth) {
        setSaving(true)
        try {
          const credentials = await onReauth(changedSensitive, normalizedValues)
          if (credentials === null) return
          await executeSave(normalizedValues, credentials)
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
      setPendingSensitivePatch(normalizedValues)
      return
    }

    await executeSave(normalizedValues)
  }

  const handleConfirmReauth = async (e: KitEvent): Promise<void> => {
    e.preventDefault()
    if (!pendingSensitivePatch || reauthBusy) return
    if (!reauthPassword) {
      setReauthError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    const code = reauthCode.trim()
    if (reauthTwoFactor && !code) {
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
      const ok = await executeSave(pendingSensitivePatch, {
        currentPassword: reauthPassword,
        ...(reauthTwoFactor ? { twoFactorCode: code } : {}),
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

  return (
    <>
      <SettingsSectionFrame
        title={t('settings.account', undefined, { defaultValue: 'Account' })}
        headerAddon={saving ? <Spinner size="xs" /> : undefined}
        className={className}
        dataMolId={dataMolId}
        variant={variant}
        collapsible={collapsible}
        defaultOpen={defaultOpen}
        open={open}
        onOpenChange={onOpenChange}
        summary={summary}
      >
        <FormArea
          as="form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            void triggerSave()
          }}
          className={cm.stack(3)}
        >
          {fields.map((field) => {
            const fieldError = fieldErrors[field.name]
            const inputId = `settings-field-${field.name}`
            const errId = `${inputId}-error`
            return (
              <Box as="div" key={field.name}>
                <Input
                  id={inputId}
                  label={field.label}
                  type={field.type ?? 'text'}
                  value={values[field.name] ?? ''}
                  onChange={(e) => {
                    const next = readInputValue(e)
                    setValues((prev) => ({ ...prev, [field.name]: next }))
                    setSaved(false)
                    if (fieldErrors[field.name]) {
                      setFieldErrors((prev) => {
                        const copy = { ...prev }
                        delete copy[field.name]
                        return copy
                      })
                    }
                  }}
                  onBlur={saveMode === 'blur' ? () => void triggerSave() : undefined}
                  autoComplete={field.autoComplete}
                  maxLength={field.maxLength}
                  required={field.required}
                  size="sm"
                  aria-invalid={fieldError ? true : undefined}
                  aria-describedby={fieldError ? errId : undefined}
                  data-mol-id={`account-field-${field.name}`}
                />
                {fieldError ? (
                  <Text
                    as="p"
                    id={errId}
                    role="alert"
                    className={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}
                  >
                    {fieldError}
                  </Text>
                ) : null}
              </Box>
            )
          })}
          {saveError ? (
            <Text
              as="p"
              role="alert"
              className={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}
            >
              {saveError}
            </Text>
          ) : null}
          {saveMode === 'submit' && (
            <Box as="div">
              <Button
                type="submit"
                size="sm"
                disabled={!dirty || saving}
                data-mol-id="account-save"
              >
                {saving
                  ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
                  : saved
                    ? t('settings.saved', undefined, { defaultValue: 'Saved' })
                    : t('settings.save', undefined, { defaultValue: 'Save' })}
              </Button>
            </Box>
          )}
        </FormArea>
        {children ? (
          <Box as="div" className={cm.sp('mt', 3)}>
            {children}
          </Box>
        ) : null}
      </SettingsSectionFrame>

      <Modal
        open={pendingSensitivePatch !== null}
        onClose={() => {
          setPendingSensitivePatch(null)
          setReauthPassword('')
          setReauthCode('')
          setReauthError('')
        }}
        title={t('settings.reauthTitle', undefined, { defaultValue: 'Confirm your identity' })}
      >
        {reauthError ? (
          <Alert status="error" className={cm.sp('mb', 4)}>
            {reauthError}
          </Alert>
        ) : null}
        <FormArea as="form" noValidate onSubmit={handleConfirmReauth} className={cm.stack(4)}>
          <Box as="div">
            <Input
              id="account-reauth-password"
              label={t('settings.twoFactorPassword', undefined, {
                defaultValue: 'Current password',
              })}
              type="password"
              value={reauthPassword}
              onChange={(e) => setReauthPassword(readInputValue(e))}
              autoComplete="current-password"
              required
              data-mol-id="account-reauth-password"
            />
          </Box>
          {reauthTwoFactor && (
            <Box as="div">
              <Input
                id="account-reauth-two-factor"
                label={t('settings.twoFactorCode', undefined, {
                  defaultValue: 'Authentication code',
                })}
                type="text"
                value={reauthCode}
                onChange={(e) => setReauthCode(readInputValue(e))}
                autoComplete="one-time-code"
                required
                data-mol-id="account-reauth-two-factor"
              />
            </Box>
          )}
          <Button type="submit" fullWidth loading={reauthBusy} data-mol-id="account-reauth-confirm">
            {t('settings.confirm', undefined, { defaultValue: 'Confirm' })}
          </Button>
        </FormArea>
      </Modal>
    </>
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
 * @param props - Field visibility, custom fields, re-auth hook, additional content and styling.
 * @returns The account settings section.
 */
export function AccountSection({
  showName = true,
  showEmail = true,
  fields,
  initialValues,
  saveMode,
  onSave,
  onReauth,
  reauthTwoFactor,
  dataMolId,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: AccountSectionProps = {}): JSX.Element {
  if (fields && fields.length > 0) {
    return (
      <CustomAccountFieldsSection
        fields={fields}
        initialValues={initialValues}
        saveMode={saveMode}
        onSave={onSave}
        onReauth={onReauth}
        reauthTwoFactor={reauthTwoFactor}
        dataMolId={dataMolId}
        className={className}
        variant={variant}
        collapsible={collapsible}
        defaultOpen={defaultOpen}
        open={open}
        onOpenChange={onOpenChange}
        summary={summary}
      >
        {children}
      </CustomAccountFieldsSection>
    )
  }

  return (
    <DefaultAccountSection
      showName={showName}
      showEmail={showEmail}
      dataMolId={dataMolId}
      className={className}
      variant={variant}
      collapsible={collapsible}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      summary={summary}
    >
      {children}
    </DefaultAccountSection>
  )
}

/** Default name/email auto-saving section using `useProfileForm`. */
function DefaultAccountSection({
  showName = true,
  showEmail = true,
  dataMolId,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: {
  showName?: boolean
  showEmail?: boolean
  dataMolId?: string
  children?: ReactNode
  className?: string
} & SettingsSectionCollapsibleProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const authClient = useAuthClient<UserProfile>()
  const profile = useProfileForm<UserProfile, AccountValues>({
    defaultValues: { name: '', email: '' },
    toValues: (user) => ({ name: user.name ?? '', email: user.email ?? '' }),
    toPatch: ({ name, email }) => ({
      ...(showName && name !== undefined ? { name } : {}),
      ...(showEmail && email ? { email } : {}),
    }),
  })

  useEffect(() => {
    // The auth client owns the route, response mapping and stale-read guards.
    // An older account read must not publish over a save or a different session.
    void authClient.validateSession?.().catch((_error) => {
      // A provider's background validation must not cause an unhandled rejection:
      // render its auth state while useProfileForm reports mutation failures.
    })
  }, [authClient])

  const name = profile.register('name')
  const email = profile.register('email', { email: showEmail })
  const emailError = profile.getError('email')
  const saveError = profile.error ? (
    <Text as="p" role="alert" className={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}>
      {profile.error instanceof Error
        ? profile.error.message
        : t('settings.failedToUpdateProfile', undefined, {
            defaultValue: 'Failed to update profile',
          })}
    </Text>
  ) : null
  const saveOnBlur =
    (onBlur: () => void): (() => void) =>
    () => {
      onBlur()
      void profile.submit()
    }

  return (
    <SettingsSectionFrame
      title={t('settings.account', undefined, { defaultValue: 'Account' })}
      headerAddon={profile.isSubmitting ? <Spinner size="xs" /> : undefined}
      className={className}
      dataMolId={dataMolId}
      variant={variant}
      collapsible={collapsible}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      summary={summary}
    >
      {(showName || showEmail) && (
        <FormArea as="form" {...profile.formProps} className={cm.stack(3)}>
          {showName && (
            <Box as="div">
              <Input
                {...name}
                id="settings-name"
                label={t('settings.name', undefined, { defaultValue: 'Name' })}
                type="text"
                onBlur={saveOnBlur(name.onBlur)}
                autoComplete="name"
                size="sm"
              />
            </Box>
          )}
          {showEmail ? (
            <Box as="div">
              <Input
                {...email}
                id="settings-email"
                label={t('settings.email', undefined, { defaultValue: 'Email' })}
                type="email"
                onBlur={saveOnBlur(email.onBlur)}
                autoComplete="email"
                size="sm"
                aria-invalid={emailError ? true : undefined}
                aria-describedby={emailError ? 'settings-email-error' : undefined}
              />
              {emailError ? (
                <Text
                  as="p"
                  id="settings-email-error"
                  role="alert"
                  className={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}
                >
                  {emailError}
                </Text>
              ) : null}
              {saveError}
            </Box>
          ) : (
            saveError
          )}
        </FormArea>
      )}
      {children}
    </SettingsSectionFrame>
  )
}

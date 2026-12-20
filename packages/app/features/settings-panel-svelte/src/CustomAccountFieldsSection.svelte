<!--
  CustomAccountFieldsSection: renders configurable profile fields with
  validation, save feedback, and sensitive-field re-authentication (either
  via a custom `onReauth` callback or the built-in Confirm Identity modal).
-->
<script lang="ts">
  import type { Snippet } from 'svelte'

  import type { UserProfile } from '@molecule/app-auth'
  import { serverErrorMessage } from '@molecule/app-http'
  import { useAuth, useHttpClient, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Alert, Button, Input, Modal, Spinner } from '@molecule/app-ui-svelte'

  import SettingsSectionFrame from './SettingsSectionFrame.svelte'
  import type {
    AccountField,
    AccountSectionProps,
    SettingsSectionCollapsibleProps,
  } from './types.js'

  const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

  /** Seeds initial custom-field values from explicit `initialValues` or the signed-in user record. */
  function seedFieldValues(
    fieldList: readonly AccountField[],
    explicitValues: Record<string, string> | undefined,
    currentUser: UserProfile | null | undefined,
  ): Record<string, string> {
    const record = (currentUser ?? {}) as Record<string, unknown>
    const out: Record<string, string> = {}
    for (const field of fieldList) {
      if (explicitValues && typeof explicitValues[field.name] === 'string') {
        out[field.name] = explicitValues[field.name]
      } else if (typeof record[field.name] === 'string') {
        out[field.name] = record[field.name] as string
      } else {
        out[field.name] = ''
      }
    }
    return out
  }

  const {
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
    children?: Snippet
    className?: string
  } & SettingsSectionCollapsibleProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()
  const http = useHttpClient()

  const seeded = $derived(seedFieldValues(fields, initialValues, $user))
  const seedKey = $derived(JSON.stringify(seeded))

  let lastSeedKey = ''
  let baseline = $state<Record<string, string>>({})
  let values = $state<Record<string, string>>({})
  let fieldErrors = $state<Record<string, string>>({})
  let saveError = $state('')
  let saving = $state(false)
  let saved = $state(false)

  let pendingSensitivePatch = $state<Record<string, string> | null>(null)
  let reauthPassword = $state('')
  let reauthCode = $state('')
  let reauthError = $state('')
  let reauthBusy = $state(false)

  $effect.pre(() => {
    if (seedKey !== lastSeedKey) {
      lastSeedKey = seedKey
      const next = { ...seeded }
      baseline = next
      values = { ...next }
    }
  })

  const normalizedValues = $derived.by(() => {
    const out: Record<string, string> = {}
    for (const field of fields) {
      out[field.name] = (values[field.name] ?? seeded[field.name] ?? '').trim()
    }
    return out
  })

  const dirty = $derived(
    fields.some(
      (field) =>
        normalizedValues[field.name] !== (baseline[field.name] ?? seeded[field.name] ?? '').trim(),
    ),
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
    fieldErrors = nextErrors
    return Object.keys(nextErrors).length === 0
  }

  const executeSave = async (
    patch: Record<string, string>,
    extra?: Record<string, unknown>,
  ): Promise<boolean> => {
    saving = true
    saveError = ''
    saved = false
    const payload: Record<string, unknown> = { ...patch, ...(extra ?? {}) }
    try {
      if (onSave) {
        await onSave(payload)
      } else if ($user?.id) {
        await http.patch(`/api/users/${$user.id}`, payload)
      }
      baseline = { ...patch }
      values = { ...patch }
      saved = true
      return true
    } catch (err) {
      const message =
        serverErrorMessage(err) ??
        (err instanceof Error ? err.message : null) ??
        t('settings.failedToUpdateProfile', undefined, {
          defaultValue: 'Failed to update profile',
        })
      if (extra) {
        reauthError = message
      } else {
        saveError = message
      }
      return false
    } finally {
      saving = false
    }
  }

  const triggerSave = async (): Promise<void> => {
    if (!dirty || saving) return
    if (!validateAll()) return
    saveError = ''

    const changedSensitive = fields
      .filter(
        (field) =>
          field.sensitive &&
          normalizedValues[field.name] !==
            (baseline[field.name] ?? seeded[field.name] ?? '').trim(),
      )
      .map((field) => field.name)

    if (changedSensitive.length > 0) {
      if (onReauth) {
        saving = true
        try {
          const credentials = await onReauth(changedSensitive, normalizedValues)
          if (credentials === null) return
          await executeSave(normalizedValues, credentials)
        } catch (err) {
          saveError =
            serverErrorMessage(err) ??
            (err instanceof Error ? err.message : null) ??
            t('settings.failedToUpdateProfile', undefined, {
              defaultValue: 'Failed to update profile',
            })
        } finally {
          saving = false
        }
        return
      }
      reauthPassword = ''
      reauthCode = ''
      reauthError = ''
      pendingSensitivePatch = { ...normalizedValues }
      return
    }

    await executeSave(normalizedValues)
  }

  const handleConfirmReauth = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault()
    if (!pendingSensitivePatch || reauthBusy) return
    if (!reauthPassword) {
      reauthError = t('settings.currentPasswordRequired', undefined, {
        defaultValue: 'Enter your current password.',
      })
      return
    }
    const code = reauthCode.trim()
    if (reauthTwoFactor && !code) {
      reauthError = t('settings.twoFactorCodeRequired', undefined, {
        defaultValue: 'Enter your authentication code.',
      })
      return
    }
    reauthError = ''
    reauthBusy = true
    try {
      const ok = await executeSave(pendingSensitivePatch, {
        currentPassword: reauthPassword,
        ...(reauthTwoFactor ? { twoFactorCode: code } : {}),
      })
      if (ok) {
        pendingSensitivePatch = null
        reauthPassword = ''
        reauthCode = ''
      }
    } finally {
      reauthBusy = false
    }
  }
</script>

{#snippet savingAddon()}<Spinner size="xs" />{/snippet}

<SettingsSectionFrame
  title={t('settings.account', undefined, { defaultValue: 'Account' })}
  headerAddon={saving ? savingAddon : undefined}
  {className}
  {dataMolId}
  {variant}
  {collapsible}
  {defaultOpen}
  {open}
  {onOpenChange}
  {summary}
>
  <form
    novalidate
    onsubmit={(e) => {
      e.preventDefault()
      void triggerSave()
    }}
    class={cm.stack(3)}
  >
    {#each fields as field (field.name)}
      {@const fieldError = fieldErrors[field.name]}
      {@const inputId = `settings-field-${field.name}`}
      {@const errId = `${inputId}-error`}
      <div>
        <Input
          id={inputId}
          label={field.label}
          type={field.type ?? 'text'}
          value={values[field.name] ?? seeded[field.name] ?? ''}
          onValueChange={(next) => {
            values = { ...values, [field.name]: next }
            saved = false
            if (fieldErrors[field.name]) {
              const copy = { ...fieldErrors }
              delete copy[field.name]
              fieldErrors = copy
            }
          }}
          onBlur={saveMode === 'blur' ? () => void triggerSave() : undefined}
          autoComplete={field.autoComplete}
          maxLength={field.maxLength}
          required={field.required}
          size="sm"
          aria-invalid={fieldError ? 'true' : undefined}
          aria-describedby={fieldError ? errId : undefined}
          data-mol-id={`account-field-${field.name}`}
        />
        {#if fieldError}
          <p id={errId} role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}>
            {fieldError}
          </p>
        {/if}
      </div>
    {/each}
    {#if saveError}
      <p role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}>
        {saveError}
      </p>
    {/if}
    {#if saveMode === 'submit'}
      <div>
        <Button type="submit" size="sm" disabled={!dirty || saving} data-mol-id="account-save">
          {saving
            ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
            : saved
              ? t('settings.saved', undefined, { defaultValue: 'Saved' })
              : t('settings.save', undefined, { defaultValue: 'Save' })}
        </Button>
      </div>
    {/if}
  </form>
  {#if typeof children === 'function'}
    <div class={cm.sp('mt', 3)}>{@render children?.()}</div>
  {:else if children !== undefined && children !== null}
    <div class={cm.sp('mt', 3)}>{children}</div>
  {/if}
</SettingsSectionFrame>

<Modal
  open={pendingSensitivePatch !== null}
  onClose={() => {
    pendingSensitivePatch = null
    reauthPassword = ''
    reauthCode = ''
    reauthError = ''
  }}
  title={t('settings.reauthTitle', undefined, { defaultValue: 'Confirm your identity' })}
>
  {#if reauthError}
    <Alert status="error" className={cm.sp('mb', 4)}>
      {reauthError}
    </Alert>
  {/if}
  <form novalidate onsubmit={handleConfirmReauth} class={cm.stack(4)}>
    <div>
      <Input
        id="account-reauth-password"
        label={t('settings.twoFactorPassword', undefined, {
          defaultValue: 'Current password',
        })}
        type="password"
        value={reauthPassword}
        onValueChange={(value) => (reauthPassword = value)}
        autoComplete="current-password"
        required
        data-mol-id="account-reauth-password"
      />
    </div>
    {#if reauthTwoFactor}
      <div>
        <Input
          id="account-reauth-two-factor"
          label={t('settings.twoFactorCode', undefined, {
            defaultValue: 'Authentication code',
          })}
          type="text"
          value={reauthCode}
          onValueChange={(value) => (reauthCode = value)}
          autoComplete="one-time-code"
          required
          data-mol-id="account-reauth-two-factor"
        />
      </div>
    {/if}
    <Button type="submit" fullWidth loading={reauthBusy} data-mol-id="account-reauth-confirm">
      {t('settings.confirm', undefined, { defaultValue: 'Confirm' })}
    </Button>
  </form>
</Modal>

<!--
  ResetPasswordForm: composable Molecule reset-password form using
  `<FloatingInput>`, `<Button>`, and standard `cm.auth*` layout classes, with
  progressive or always-visible two-factor support and Back navigation.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import {
    Link,
    useLogin,
    useNavigate,
    usePasswordReset,
    useTranslation,
  } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Button, FloatingInput, Icon } from '@molecule/app-ui-svelte'

  import { isTwoFactorChallengeError, resolveAuthError } from './errorMessage.js'
  import type { ResetPasswordFormProps } from './types.js'

  let {
    identifierMode = 'email',
    showIdentifier = true,
    identifier: identifierProp,
    defaultIdentifier = '',
    onIdentifierChange,
    onIdentifierBlur,
    identifierPlaceholder,
    identifierAutoFocus = false,
    showToken = true,
    initialToken = '',
    tokenPlaceholder,
    passwordPlaceholder,
    passwordAutoFocus = false,
    minPasswordLength = 8,
    showPasswordHint = false,
    twoFactor = 'progressive',
    twoFactorPlaceholder,
    twoFactorMaxLength,
    backTo = '/login',
    onBack,
    showBack = true,
    submitLabel,
    submittingLabel,
    successMessage,
    identifierId,
    passwordId = 'reset-password',
    twoFactorId = 'reset-two-factor',
    noValidate = false,
    invalidField = '',
    formatError,
    onSubmit,
    onSuccess,
    redirectTo = '/',
    className,
    dataMolId = 'reset-password-form',
    children,
  }: ResetPasswordFormProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { confirmStatus, confirmReset } = usePasswordReset()
  const { status: loginStatus, login } = useLogin()

  let uncontrolledIdentifier = $state(untrack(() => defaultIdentifier))
  const identifier = $derived(
    identifierProp !== undefined ? identifierProp : uncontrolledIdentifier,
  )
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) uncontrolledIdentifier = next
    onIdentifierChange?.(next)
  }

  let token = $state(untrack(() => initialToken))
  let password = $state('')
  let twoFactorToken = $state('')
  let twoFactorRequired = $state(false)
  let submitting = $state(false)
  let completed = $state(false)
  let error = $state<string | null>(null)
  let twoFactorInvalid = $state(false)
  let twoFactorRef = $state<HTMLInputElement | null>(null)

  const resolvedIdentifierId = $derived(
    identifierId ?? (identifierMode === 'username' ? 'reset-username' : 'reset-email'),
  )
  const isBusy = $derived(submitting || $confirmStatus === 'pending' || $loginStatus === 'pending')
  const showTwoFactorField = $derived(
    twoFactor === 'always' || (twoFactor === 'progressive' && twoFactorRequired),
  )
  const backAriaLabel = $derived(t('common.goBack', undefined, { defaultValue: 'Go back' }))

  const focusTwoFactor = (): void => {
    if (twoFactorRef) {
      twoFactorRef.focus()
      return
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => twoFactorRef?.focus())
    }
  }

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy) return
    error = null
    twoFactorInvalid = false
    submitting = true
    const trimmedIdentifier = identifier.trim()
    const trimmedToken = token.trim()
    const trimmedCode = twoFactorToken.trim()
    try {
      if (onSubmit) {
        const result = await onSubmit({
          identifier: trimmedIdentifier,
          token: trimmedToken,
          password,
          twoFactorToken: trimmedCode,
        })
        if (result?.twoFactorRequired) {
          twoFactorRequired = true
          twoFactorInvalid = true
          error = t('user.error.tokenRequired', undefined, {
            defaultValue: 'Token is required.',
          })
          focusTwoFactor()
          return
        }
      } else {
        await confirmReset({
          token: trimmedToken,
          password,
          ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
        })
        if (showIdentifier && trimmedIdentifier) {
          const result = await login({
            email: trimmedIdentifier,
            ...(identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
            password,
            ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
          })
          await onSuccess?.()
          if (redirectTo !== null) {
            navigate(result?.twoFactorRequired ? backTo : redirectTo, { replace: true })
          } else {
            completed = true
          }
          return
        }
      }
      await onSuccess?.()
      if (redirectTo !== null) {
        navigate(redirectTo, { replace: true })
      } else {
        completed = true
      }
    } catch (caught) {
      if (isTwoFactorChallengeError(caught) && twoFactor !== 'none') {
        twoFactorRequired = true
        twoFactorInvalid = true
        focusTwoFactor()
      }
      error = resolveAuthError(
        caught,
        t('auth.resetPassword.couldNotReset', undefined, {
          defaultValue: 'Could not reset password.',
        }),
        formatError,
      )
    } finally {
      submitting = false
    }
  }

  const resolvedIdentifierPlaceholder = $derived(
    identifierPlaceholder ??
      (identifierMode === 'username'
        ? t('auth.username', undefined, { defaultValue: 'Username' })
        : t('auth.resetPassword.email', undefined, { defaultValue: 'Email' })),
  )
</script>

{#snippet backControl()}
  {#if showBack}
    {#if onBack}
      <Button
        type="button"
        size="lg"
        color="secondary"
        className={cm.authBackButton}
        onClick={onBack}
        aria-label={backAriaLabel}
      >
        <Icon name="arrow-left" size={25} />
      </Button>
    {:else}
      <Link
        to={backTo}
        class={cm.cn(
          cm.button({ variant: 'solid', color: 'secondary', size: 'lg' }),
          cm.authBackButton,
        )}
        aria-label={backAriaLabel}
      >
        <Icon name="arrow-left" size={25} />
      </Link>
    {/if}
  {/if}
{/snippet}

{#if completed}
  <div class={className} data-mol-id={dataMolId}>
    <p role="status" class={cm.authField}>
      {successMessage ??
        t('auth.resetPassword.passwordUpdated', undefined, {
          defaultValue: 'Password updated.',
        })}
    </p>
    {#if showBack}
      <div class={cm.authButtonRow}>{@render backControl()}</div>
    {/if}
  </div>
{:else}
  <div class={className} data-mol-id={dataMolId}>
    <form novalidate={noValidate} onsubmit={(event) => void handleSubmit(event)}>
      {#if showIdentifier}
        <div class={cm.authField}>
          <FloatingInput
            id={resolvedIdentifierId}
            name={identifierMode === 'username' ? 'username' : 'email'}
            type={identifierMode === 'username' ? 'text' : 'email'}
            value={identifier}
            onValueChange={setIdentifier}
            onBlur={onIdentifierBlur}
            autoComplete={identifierMode === 'username' ? 'username' : 'email'}
            autoFocus={identifierAutoFocus}
            required
            aria-invalid={invalidField === 'identifier' || undefined}
            placeholder={resolvedIdentifierPlaceholder}
          />
        </div>
      {/if}
      {#if showToken}
        <div class={cm.authField}>
          <FloatingInput
            id="reset-token"
            name="token"
            type="text"
            value={token}
            onValueChange={(value) => (token = value)}
            autoComplete="one-time-code"
            required
            placeholder={tokenPlaceholder ??
              t('auth.resetPassword.token', undefined, { defaultValue: 'Password Reset Token' })}
          />
        </div>
      {/if}
      <div class={cm.authField}>
        <FloatingInput
          id={passwordId}
          name="password"
          type="password"
          value={password}
          onValueChange={(value) => (password = value)}
          autoComplete="new-password"
          autoFocus={passwordAutoFocus}
          minLength={minPasswordLength}
          aria-describedby={showPasswordHint ? 'reset-password-hint' : undefined}
          required
          aria-invalid={invalidField === 'password' || undefined}
          placeholder={passwordPlaceholder ??
            t('auth.resetPassword.newPassword', undefined, {
              defaultValue: 'Enter New Password',
            })}
        />
        {#if showPasswordHint}
          <p id="reset-password-hint" class={cm.formHint}>
            {t(
              'forms.minLength',
              { minLength: minPasswordLength },
              { defaultValue: 'Must be at least {{minLength}} characters' },
            )}
          </p>
        {/if}
      </div>
      {#if showTwoFactorField}
        <div class={cm.authField}>
          <FloatingInput
            bind:ref={twoFactorRef}
            id={twoFactorId}
            name="twoFactorToken"
            type="text"
            inputMode={twoFactorMaxLength && twoFactorMaxLength > 10 ? undefined : 'numeric'}
            maxLength={twoFactorMaxLength}
            value={twoFactorToken}
            onValueChange={(value) => (twoFactorToken = value)}
            autoComplete="one-time-code"
            required={twoFactor === 'progressive' && twoFactorRequired}
            aria-invalid={invalidField === 'twoFactor' || twoFactorInvalid || undefined}
            placeholder={twoFactorPlaceholder ??
              t('auth.resetPassword.twoFactor', undefined, {
                defaultValue: 'Two-Factor Token (If enabled)',
              })}
          />
        </div>
      {/if}
      {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
      <div class={cm.authButtonRow}>
        {#if !isBusy}
          {@render backControl()}
        {/if}
        <Button
          type="submit"
          size="lg"
          color="success"
          className={isBusy || !showBack ? cm.authLoginSubmitFull : cm.authSubmitButton}
          disabled={isBusy}
        >
          {isBusy
            ? (submittingLabel ??
              t('auth.resetPassword.loggingIn', undefined, { defaultValue: 'Logging in...' }))
            : (submitLabel ??
              t('auth.resetPassword.submit', undefined, {
                defaultValue: 'Set password & log in',
              }))}
        </Button>
      </div>
      {#if error}
        <div class={cm.authFormError} role="alert" data-mol-id="reset-error">
          {error}
        </div>
      {/if}
    </form>
  </div>
{/if}

<!--
  LoginForm: composable Molecule login form using `<FloatingInput>`, `<Button>`,
  and the standard `cm.auth*` ClassMap tokens (`primary` Sign Up + `success`
  Log In, busy-state submit expansion, and progressive or always-visible 2FA).
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { Link, useLogin, useNavigate, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Button, FloatingInput } from '@molecule/app-ui-svelte'

  import { isTwoFactorChallengeError, resolveAuthError } from './errorMessage.js'
  import type { LoginFormProps, LoginFormResult } from './types.js'

  let {
    identifierMode = 'email',
    identifier: identifierProp,
    defaultIdentifier = '',
    onIdentifierChange,
    onIdentifierBlur,
    identifierPlaceholder,
    identifierAutoFocus = false,
    passwordPlaceholder,
    passwordAutoFocus = false,
    twoFactor = 'progressive',
    twoFactorPlaceholder,
    twoFactorMaxLength,
    signUpTo = '/signup',
    onSignUp,
    signUpLabel,
    showSignUp = true,
    forgotPasswordTo = '/forgot-password',
    onForgotPassword,
    forgotPasswordLabel,
    showForgotPassword = true,
    submitLabel,
    submittingLabel,
    submitDisabled = false,
    identifierId,
    passwordId = 'login-password',
    twoFactorId = 'login-two-factor',
    noValidate = false,
    invalidField = '',
    externalError = null,
    formatError,
    onSubmit,
    onSuccess,
    redirectTo = '/',
    className,
    dataMolId = 'login-form',
    children,
  }: LoginFormProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { status: loginStatus, login } = useLogin()

  let uncontrolledIdentifier = $state(untrack(() => defaultIdentifier))
  const identifier = $derived(
    identifierProp !== undefined ? identifierProp : uncontrolledIdentifier,
  )
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) uncontrolledIdentifier = next
    onIdentifierChange?.(next)
  }

  let password = $state('')
  let twoFactorToken = $state('')
  let twoFactorRequired = $state(false)
  let submitting = $state(false)
  let error = $state<string | null>(null)
  let twoFactorInvalid = $state(false)
  let twoFactorRef = $state<HTMLInputElement | null>(null)

  const resolvedIdentifierId = $derived(
    identifierId ?? (identifierMode === 'username' ? 'login-username' : 'login-email'),
  )
  const isBusy = $derived(submitting || $loginStatus === 'pending')
  const showTwoFactorField = $derived(
    twoFactor === 'always' || (twoFactor === 'progressive' && twoFactorRequired),
  )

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
    const trimmedToken = twoFactorToken.trim()
    try {
      let result: LoginFormResult | void
      if (onSubmit) {
        result = await onSubmit({
          identifier: trimmedIdentifier,
          password,
          twoFactorToken: trimmedToken,
        })
      } else {
        const credentials = {
          email: trimmedIdentifier,
          ...(identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
          password,
          ...(trimmedToken ? { twoFactorToken: trimmedToken } : {}),
        }
        result = await login(credentials)
      }
      if (result?.twoFactorRequired) {
        twoFactorRequired = true
        twoFactorInvalid = true
        error = t('user.error.tokenRequired', undefined, {
          defaultValue: 'Token is required.',
        })
        focusTwoFactor()
        return
      }
      await onSuccess?.()
      if (redirectTo !== null) {
        navigate(redirectTo, { replace: true })
      }
    } catch (caught) {
      if (isTwoFactorChallengeError(caught) && twoFactor !== 'none') {
        twoFactorRequired = true
        twoFactorInvalid = true
        focusTwoFactor()
      }
      error = resolveAuthError(
        caught,
        t('auth.error.loginFailed', undefined, { defaultValue: 'Login failed' }),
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
        : t('auth.login.email', undefined, { defaultValue: 'Email' })),
  )
  const resolvedPasswordPlaceholder = $derived(
    passwordPlaceholder ?? t('auth.login.password', undefined, { defaultValue: 'Password' }),
  )
  const resolvedTwoFactorPlaceholder = $derived(
    twoFactorPlaceholder ??
      t('auth.login.twoFactor', undefined, { defaultValue: 'Two-Factor Token (If enabled)' }),
  )
  const displayError = $derived(error || externalError)
</script>

<div class={className} data-mol-id={dataMolId}>
  <form novalidate={noValidate} onsubmit={(event) => void handleSubmit(event)}>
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
    <div class={cm.authField}>
      <FloatingInput
        id={passwordId}
        name="password"
        type="password"
        value={password}
        onValueChange={(value) => (password = value)}
        autoComplete="current-password"
        autoFocus={passwordAutoFocus}
        required
        aria-invalid={invalidField === 'password' || undefined}
        placeholder={resolvedPasswordPlaceholder}
      />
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
          placeholder={resolvedTwoFactorPlaceholder}
        />
      </div>
    {/if}
    <div class={cm.authButtonRow}>
      {#if showSignUp && !isBusy}
        {#if onSignUp}
          <Button
            type="button"
            size="lg"
            color="primary"
            className={cm.authLoginSignup}
            onClick={onSignUp}
          >
            {signUpLabel ?? t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })}
          </Button>
        {:else}
          <Link
            to={signUpTo}
            class={cm.cn(
              cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
              cm.authLoginSignup,
            )}
          >
            {signUpLabel ?? t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })}
          </Link>
        {/if}
      {/if}
      <Button
        type="submit"
        size="lg"
        color="success"
        className={isBusy || !showSignUp ? cm.authLoginSubmitFull : cm.authLoginSubmit}
        disabled={isBusy || submitDisabled}
      >
        {isBusy
          ? (submittingLabel ??
            t('auth.login.loggingIn', undefined, { defaultValue: 'Logging in...' }))
          : (submitLabel ?? t('auth.login.logIn', undefined, { defaultValue: 'Log in' }))}
      </Button>
    </div>
    {#if displayError}
      <div class={cm.authFormError} role="alert" data-mol-id="login-error">
        {displayError}
      </div>
    {/if}
  </form>
  {#if showForgotPassword}
    <div class={cm.authAfterSubmit}>
      {#if onForgotPassword}
        <button type="button" onclick={onForgotPassword} class={cm.forgotPasswordLink}>
          {forgotPasswordLabel ??
            t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })}
        </button>
      {:else}
        <Link to={forgotPasswordTo} class={cm.forgotPasswordLink}>
          {forgotPasswordLabel ??
            t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })}
        </Link>
      {/if}
    </div>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>

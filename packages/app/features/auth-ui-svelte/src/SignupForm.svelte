<!--
  SignupForm: composable Molecule signup form using `<FloatingInput>`,
  `<Button>`, and the standard `cm.auth*` ClassMap tokens (`secondary` Back
  arrow + `primary` Sign Up, busy-state submit expansion, and composable
  `children` for app-specific fields).
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { Link, useNavigate, useSignup, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Button, FloatingInput, Icon } from '@molecule/app-ui-svelte'

  import { resolveAuthError } from './errorMessage.js'
  import type { SignupFormProps } from './types.js'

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
    minPasswordLength = 8,
    showPasswordHint = false,
    showName = true,
    namePlaceholder,
    backTo = '/login',
    onBack,
    showBack = true,
    submitLabel,
    submittingLabel,
    submitDisabled = false,
    identifierId,
    passwordId = 'signup-password',
    noValidate = false,
    invalidField = '',
    externalError = null,
    formatError,
    onSubmit,
    onSuccess,
    redirectTo = '/',
    className,
    dataMolId = 'signup-form',
    children,
  }: SignupFormProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { status: signupStatus, signup } = useSignup()

  let uncontrolledIdentifier = $state(untrack(() => defaultIdentifier))
  const identifier = $derived(
    identifierProp !== undefined ? identifierProp : uncontrolledIdentifier,
  )
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) uncontrolledIdentifier = next
    onIdentifierChange?.(next)
  }

  let password = $state('')
  let name = $state('')
  let submitting = $state(false)
  let error = $state<string | null>(null)

  const resolvedIdentifierId = $derived(
    identifierId ?? (identifierMode === 'username' ? 'signup-username' : 'signup-email'),
  )
  const isBusy = $derived(submitting || $signupStatus === 'pending')

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy) return
    error = null
    submitting = true
    const trimmedIdentifier = identifier.trim()
    const trimmedName = name.trim()
    try {
      if (onSubmit) {
        await onSubmit({
          identifier: trimmedIdentifier,
          password,
          name: trimmedName,
        })
      } else {
        await signup({
          email: trimmedIdentifier,
          password,
          name: trimmedName || undefined,
        })
      }
      await onSuccess?.()
      if (redirectTo !== null) {
        navigate(redirectTo, { replace: true })
      }
    } catch (caught) {
      error = resolveAuthError(
        caught,
        t('auth.error.registrationFailed', undefined, {
          defaultValue: 'Registration failed',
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
        : t('auth.signup.email', undefined, { defaultValue: 'Email (Required)' })),
  )
  const resolvedPasswordPlaceholder = $derived(
    passwordPlaceholder ??
      t('auth.signup.password', undefined, { defaultValue: 'Password (Required)' }),
  )
  const resolvedNamePlaceholder = $derived(
    namePlaceholder ?? t('auth.signup.name', undefined, { defaultValue: 'Name (optional)' }),
  )
  const backAriaLabel = $derived(t('common.goBack', undefined, { defaultValue: 'Go back' }))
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
        autoComplete="new-password"
        autoFocus={passwordAutoFocus}
        minLength={minPasswordLength}
        aria-describedby={showPasswordHint ? 'signup-password-hint' : undefined}
        required
        aria-invalid={invalidField === 'password' || undefined}
        placeholder={resolvedPasswordPlaceholder}
      />
      {#if showPasswordHint}
        <p id="signup-password-hint" class={cm.formHint}>
          {t(
            'forms.minLength',
            { minLength: minPasswordLength },
            { defaultValue: 'Must be at least {{minLength}} characters' },
          )}
        </p>
      {/if}
    </div>
    {#if showName}
      <div class={cm.authField}>
        <FloatingInput
          id="signup-name"
          name="name"
          type="text"
          value={name}
          onValueChange={(value) => (name = value)}
          autoComplete="name"
          placeholder={resolvedNamePlaceholder}
        />
      </div>
    {/if}
    {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
    <div class={cm.authButtonRow}>
      {#if showBack && !isBusy}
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
      <Button
        type="submit"
        size="lg"
        color="primary"
        className={isBusy || !showBack ? cm.authLoginSubmitFull : cm.authSubmitButton}
        disabled={isBusy || submitDisabled}
      >
        {isBusy
          ? (submittingLabel ??
            t('auth.signup.signingUp', undefined, { defaultValue: 'Signing up...' }))
          : (submitLabel ?? t('auth.signup.signUp', undefined, { defaultValue: 'Sign up' }))}
      </Button>
    </div>
    {#if displayError}
      <div class={cm.authFormError} role="alert" data-mol-id="signup-error">
        {displayError}
      </div>
    {/if}
  </form>
</div>

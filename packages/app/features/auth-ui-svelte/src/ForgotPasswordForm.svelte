<!--
  ForgotPasswordForm: composable Molecule forgot-password form using
  `<FloatingInput>`, `<Button>`, and standard `cm.auth*` layout classes, with a
  Back button before and after submission so users are never stranded.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { Link, usePasswordReset, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Button, FloatingInput, Icon } from '@molecule/app-ui-svelte'

  import { resolveAuthError } from './errorMessage.js'
  import type { ForgotPasswordFormProps } from './types.js'

  let {
    identifierMode = 'email',
    identifier: identifierProp,
    defaultIdentifier = '',
    onIdentifierChange,
    onIdentifierBlur,
    identifierPlaceholder,
    identifierRequired = true,
    identifierAutoFocus = false,
    backTo = '/login',
    onBack,
    showBack = true,
    continueTo = '/reset-password',
    showContinue = true,
    submitLabel,
    submittingLabel,
    successMessage,
    identifierId,
    noValidate = false,
    formatError,
    onSubmit,
    className,
    dataMolId = 'forgot-password-form',
    children,
  }: ForgotPasswordFormProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const { requestStatus, requestReset } = usePasswordReset()

  let uncontrolledIdentifier = $state(untrack(() => defaultIdentifier))
  const identifier = $derived(
    identifierProp !== undefined ? identifierProp : uncontrolledIdentifier,
  )
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) uncontrolledIdentifier = next
    onIdentifierChange?.(next)
  }

  let submitting = $state(false)
  let submitted = $state(false)
  let error = $state<string | null>(null)

  const resolvedIdentifierId = $derived(
    identifierId ?? (identifierMode === 'username' ? 'forgot-username' : 'forgot-email'),
  )
  const isBusy = $derived(submitting || $requestStatus === 'pending')
  const backAriaLabel = $derived(t('common.goBack', undefined, { defaultValue: 'Go back' }))

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy) return
    error = null
    submitting = true
    const trimmedIdentifier = identifier.trim()
    try {
      if (onSubmit) {
        await onSubmit({ identifier: trimmedIdentifier })
      } else {
        await requestReset({ email: trimmedIdentifier })
      }
      submitted = true
    } catch (caught) {
      error = resolveAuthError(
        caught,
        t('auth.forgotPassword.couldNotSendResetLink', undefined, {
          defaultValue: 'Could not send reset link.',
        }),
        formatError,
      )
    } finally {
      submitting = false
    }
  }

  const resolvedPlaceholder = $derived(
    identifierPlaceholder ??
      (identifierMode === 'username'
        ? t('auth.username', undefined, { defaultValue: 'Username' })
        : t('auth.forgotPassword.email', undefined, { defaultValue: 'Email' })),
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

{#if submitted}
  <div class={className} data-mol-id={dataMolId}>
    <p role="status" class={cm.authField}>
      {successMessage ??
        t('auth.forgotPassword.success', undefined, {
          defaultValue:
            'If an account with that email exists, a password reset link has been sent.',
        })}
    </p>
    {#if showBack || showContinue}
      <div class={cm.authButtonRow}>
        {@render backControl()}
        {#if showContinue}
          <Link
            to={continueTo}
            class={cm.cn(
              cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
              showBack ? cm.authSubmitButton : cm.authLoginSubmitFull,
            )}
          >
            {t('common.continue', undefined, { defaultValue: 'Continue' })}
            <Icon name="arrow-right" size={20} className={cm.authArrowIcon} />
          </Link>
        {/if}
      </div>
    {/if}
  </div>
{:else}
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
          required={identifierRequired}
          placeholder={resolvedPlaceholder}
        />
      </div>
      {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
      <div class={cm.authButtonRow}>
        {#if !isBusy}
          {@render backControl()}
        {/if}
        <Button
          type="submit"
          size="lg"
          color="primary"
          className={isBusy || !showBack ? cm.authLoginSubmitFull : cm.authSubmitButton}
          disabled={isBusy}
        >
          {isBusy
            ? (submittingLabel ??
              t('auth.forgotPassword.submitting', undefined, { defaultValue: 'Submitting...' }))
            : (submitLabel ?? t('common.submit', undefined, { defaultValue: 'Submit' }))}
        </Button>
      </div>
      {#if error}
        <div class={cm.authFormError} role="alert" data-mol-id="forgot-error">
          {error}
        </div>
      {/if}
    </form>
  </div>
{/if}

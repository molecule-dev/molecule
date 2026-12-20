<!--
  DefaultAccountSection: default name/email auto-saving section using
  `useProfileForm`. Background validation uses the auth client's configured
  route, mapping and session ownership guards. `UserProfile.email` is optional
  (phone/handle accounts have none), so email is validated only when non-empty
  and a blank email is never sent: clearing the field leaves the stored address
  untouched, and a name-only account can still save its name.
-->
<script lang="ts">
  import type { Snippet } from 'svelte'

  import type { UserProfile } from '@molecule/app-auth'
  import { useAuthClient, useProfileForm, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Input, Spinner } from '@molecule/app-ui-svelte'

  import SettingsSectionFrame from './SettingsSectionFrame.svelte'
  import type { AccountValues, SettingsSectionCollapsibleProps } from './types.js'

  const {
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
    children?: Snippet
    className?: string
  } & SettingsSectionCollapsibleProps = $props()

  const cm = $derived(getClassMap())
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
  const { formState, isSubmitting, error: profileError, submit: submitProfile } = profile

  const nameField = profile.register('name')
  const emailField = $derived(profile.register('email', { email: showEmail }))

  $effect(() => {
    // The auth client owns the route, response mapping and stale-read guards.
    // An older account read must not publish over a save or a different session.
    void authClient.validateSession?.().catch((_error) => {
      // A provider's background validation must not cause an unhandled rejection:
      // render its auth state while useProfileForm reports mutation failures.
    })
  })

  // React hands the form controller the input element through each
  // registration's `ref`, which its failed-submit focus uses. The shared
  // Svelte Input has no ref channel, so this hands the controller the
  // elements by the ids this section gave them — the same elements, the
  // same callback.
  $effect(() => {
    nameField.ref?.(showName ? document.getElementById('settings-name') : null)
    emailField.ref?.(showEmail ? document.getElementById('settings-email') : null)
    return () => {
      nameField.ref?.(null)
      emailField.ref?.(null)
    }
  })

  const emailError = $derived($formState.errors.email)
  const saveOnBlur =
    (onBlur: () => void): (() => void) =>
    () => {
      onBlur()
      void submitProfile()
    }
</script>

{#snippet profileErrorMessage()}
  {#if $profileError}
    <p role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}>
      {$profileError instanceof Error
        ? $profileError.message
        : t('settings.failedToUpdateProfile', undefined, {
            defaultValue: 'Failed to update profile',
          })}
    </p>
  {/if}
{/snippet}

{#snippet submittingAddon()}<Spinner size="xs" />{/snippet}

<SettingsSectionFrame
  title={t('settings.account', undefined, { defaultValue: 'Account' })}
  headerAddon={$isSubmitting ? submittingAddon : undefined}
  {className}
  {dataMolId}
  {variant}
  {collapsible}
  {defaultOpen}
  {open}
  {onOpenChange}
  {summary}
>
  {#if showName || showEmail}
    <form onsubmit={profile.formProps.onSubmit} class={cm.stack(3)}>
      {#if showName}
        <div>
          <Input
            value={$formState.values.name}
            name={nameField.name}
            onChange={nameField.onChange}
            onBlur={saveOnBlur(nameField.onBlur)}
            id="settings-name"
            label={t('settings.name', undefined, { defaultValue: 'Name' })}
            type="text"
            autoComplete="name"
            size="sm"
          />
        </div>
      {/if}
      {#if showEmail}
        <div>
          <Input
            value={$formState.values.email}
            name={emailField.name}
            onChange={emailField.onChange}
            onBlur={saveOnBlur(emailField.onBlur)}
            id="settings-email"
            label={t('settings.email', undefined, { defaultValue: 'Email' })}
            type="email"
            autoComplete="email"
            size="sm"
            aria-invalid={emailError ? 'true' : undefined}
            aria-describedby={emailError ? 'settings-email-error' : undefined}
          />
          {#if emailError}
            <p
              id="settings-email-error"
              role="alert"
              class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}
            >
              {emailError}
            </p>
          {/if}
          {@render profileErrorMessage?.()}
        </div>
      {:else}
        {@render profileErrorMessage?.()}
      {/if}
    </form>
  {/if}
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</SettingsSectionFrame>

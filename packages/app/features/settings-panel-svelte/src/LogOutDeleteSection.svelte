<!--
  LogOutDeleteSection: bottom actions — Log out + Delete account.

  Owns the delete-account modal internally (the trigger lives in the same
  section so the modal lives here too). Reads `onClose` from the
  `SettingsContainer` context to dismiss the panel after either action and
  navigates to `redirectTo` (default `/login`).
-->
<script lang="ts">
  import { onDestroy } from 'svelte'
  import { get } from 'svelte/store'

  import type { UserProfile } from '@molecule/app-auth'
  import { serverErrorMessage } from '@molecule/app-http'
  import { useAuth, useHttpClient, useRouter, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Alert, Button, Input, Modal } from '@molecule/app-ui-svelte'

  import { useSettingsPanelContext } from './context.js'
  import type { LogOutDeleteSectionProps } from './types.js'

  const {
    onBeforeLogout,
    onLogout,
    onAfterLogout,
    redirectTo = '/login',
    showDelete = true,
    onBeforeDelete,
    onDelete,
    onAfterDelete,
    deletePasswordField = 'password',
    confirmText,
    confirmLabel,
    confirmMismatchMessage,
    confirmNormalizer,
    requireTwoFactorOnDelete = false,
    dataMolId,
    children,
    className,
  }: LogOutDeleteSectionProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const { navigate } = useRouter()
  const { user, logout } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { onClose } = useSettingsPanelContext()

  const userId = $derived($user?.id)

  let showModal = $state(false)
  let confirmValue = $state('')
  let password = $state('')
  let twoFactorCode = $state('')
  let deletePhase = $state<'before' | 'request' | null>(null)
  const loading = $derived(deletePhase !== null)
  let deleteGeneration = 0
  let error = $state('')
  let signingOut = $state(false)
  let logoutError = $state('')

  $effect(() => {
    void userId
    return () => {
      deleteGeneration += 1
    }
  })

  onDestroy(() => {
    deleteGeneration += 1
  })

  const finish = (): void => {
    onClose()
    navigate(redirectTo)
  }

  const closeDelete = (): void => {
    deleteGeneration += 1
    if (deletePhase === 'before') deletePhase = null
    showModal = false
    confirmValue = ''
    twoFactorCode = ''
    error = ''
  }

  const handleLogout = async (): Promise<void> => {
    if (signingOut || loading) return
    signingOut = true
    logoutError = ''
    let signedOut = false
    try {
      if (onBeforeLogout) await onBeforeLogout()
      if (onLogout) await onLogout()
      else await logout()
      signedOut = true
    } catch (err) {
      logoutError =
        serverErrorMessage(err) ??
        t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' })
    }
    if (!signedOut) {
      signingOut = false
      return
    }
    try {
      if (onAfterLogout) await onAfterLogout()
    } finally {
      signingOut = false
      finish()
    }
  }

  const handleDelete = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault()
    const currentUserId = get(user)?.id
    if (!currentUserId || loading || signingOut) return
    if (confirmText) {
      const normalize = confirmNormalizer ?? ((value: string) => value.trim())
      if (normalize(confirmValue) !== normalize(confirmText)) {
        error =
          confirmMismatchMessage ??
          t(
            'settings.deleteAccountModal.confirmMismatch',
            { value: confirmText },
            { defaultValue: 'Confirmation text does not match.' },
          )
        return
      }
    }
    if (!password) {
      error = t('settings.currentPasswordRequired', undefined, {
        defaultValue: 'Enter your current password.',
      })
      return
    }
    const code = twoFactorCode.trim()
    if (requireTwoFactorOnDelete && !code) {
      error = t('settings.twoFactorCodeRequired', undefined, {
        defaultValue: 'Enter your authentication code.',
      })
      return
    }
    const generation = deleteGeneration
    let requestSent = false
    let deleted = false
    deletePhase = 'before'
    error = ''
    try {
      if (onBeforeDelete) await onBeforeDelete()
      if (generation !== deleteGeneration || get(user)?.id !== currentUserId) return
      requestSent = true
      deletePhase = 'request'
      if (onDelete) {
        await onDelete({
          userId: currentUserId,
          password,
          ...(requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
          ...(confirmText ? { confirmation: confirmValue } : {}),
        })
      } else {
        await http.delete(`/api/users/${currentUserId}`, {
          data: {
            [deletePasswordField]: password,
            ...(requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
          },
        })
      }
      if (onLogout) await onLogout()
      else await logout()
      deleted = true
    } catch (err) {
      if (generation === deleteGeneration) {
        error =
          serverErrorMessage(err) ??
          t('settings.failedToDeleteAccount', undefined, {
            defaultValue: 'Failed to delete account.',
          })
      }
    } finally {
      if (requestSent || generation === deleteGeneration) deletePhase = null
    }
    if (!deleted) return
    showModal = false
    confirmValue = ''
    password = ''
    twoFactorCode = ''
    try {
      if (onAfterDelete) await onAfterDelete()
    } finally {
      finish()
    }
  }
</script>

{#if $user}
  <section class={cm.cn(cm.stack(3), className)} data-mol-id={dataMolId}>
    <Button color="error" fullWidth onClick={handleLogout} data-mol-id="user-menu-logout">
      {t('settings.logOut', undefined, { defaultValue: 'Sign out' })}
    </Button>
    {#if showDelete}
      <Button
        variant="ghost"
        fullWidth
        onClick={() => (showModal = true)}
        data-mol-id="user-menu-delete-account"
      >
        {t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
      </Button>
    {/if}
    {#if logoutError}
      <Alert status="error">{logoutError}</Alert>
    {/if}
    {#if typeof children === 'function'}
      {@render children?.()}
    {:else if children !== undefined && children !== null}
      {children}
    {/if}
  </section>

  {#if showDelete}
    <Modal
      open={showModal}
      onClose={closeDelete}
      title={t('settings.deleteAccountModal.title', undefined, {
        defaultValue: 'Delete Account',
      })}
    >
      <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 4))}>
        {t('settings.deleteAccountModal.warning', undefined, {
          defaultValue: 'This action cannot be undone. Please enter your password to confirm.',
        })}
      </p>
      {#if error}
        <Alert status="error" className={cm.sp('mb', 4)}>
          {error}
        </Alert>
      {/if}
      <form novalidate onsubmit={handleDelete} class={cm.stack(4)}>
        {#if confirmText}
          <div>
            <Input
              id="delete-confirm"
              label={confirmLabel ??
                t(
                  'settings.deleteAccountModal.confirmLabel',
                  { value: confirmText },
                  { defaultValue: 'Type {{value}} to confirm' },
                )}
              type="text"
              value={confirmValue}
              onValueChange={(value) => (confirmValue = value)}
              autoComplete="off"
              required
              data-mol-id="delete-confirm"
            />
          </div>
        {/if}
        <div>
          <Input
            id="delete-pw"
            label={t('settings.deleteAccountModal.password', undefined, {
              defaultValue: 'Password',
            })}
            type="password"
            value={password}
            onChange={(e) => (password = (e.target as HTMLInputElement).value)}
            required
          />
        </div>
        {#if requireTwoFactorOnDelete}
          <div>
            <Input
              id="delete-two-factor-code"
              label={t('settings.twoFactorCode', undefined, {
                defaultValue: 'Authentication code',
              })}
              type="text"
              value={twoFactorCode}
              onValueChange={(value) => (twoFactorCode = value)}
              autoComplete="one-time-code"
              data-mol-id="delete-two-factor-code"
              required
            />
          </div>
        {/if}
        <Button type="submit" color="error" fullWidth {loading}>
          {loading
            ? t('settings.deleteAccountModal.deleting', undefined, {
                defaultValue: 'Deleting...',
              })
            : t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
        </Button>
      </form>
    </Modal>
  {/if}
{/if}

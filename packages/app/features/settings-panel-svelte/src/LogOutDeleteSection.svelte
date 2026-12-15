<!--
  LogOutDeleteSection: bottom actions — Log out + Delete account.

  Owns the delete-account modal internally (the trigger lives in the same
  section so the modal lives here too). Reads `onClose` from the
  `SettingsContainer` context to dismiss the panel after either action and
  navigates to `/login`.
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
    onAfterLogout,
    onBeforeDelete,
    requireTwoFactorOnDelete = false,
    children,
    className,
  }: LogOutDeleteSectionProps = $props()
  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const { navigate } = useRouter()
  const { user, logout } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { onClose } = useSettingsPanelContext()

  let showModal = $state(false)
  let password = $state('')
  let twoFactorCode = $state('')
  let deletePhase = $state<'before' | 'request' | null>(null)
  const loading = $derived(deletePhase !== null)
  let deleteGeneration = 0
  let error = $state('')
  let signingOut = $state(false)
  let logoutError = $state('')

  onDestroy(() => {
    deleteGeneration += 1
  })

  const closeDelete = (): void => {
    deleteGeneration += 1
    if (deletePhase === 'before') deletePhase = null
    showModal = false
    twoFactorCode = ''
  }

  const handleLogout = async (): Promise<void> => {
    if (signingOut || loading) return
    signingOut = true
    logoutError = ''
    try {
      if (onBeforeLogout) await onBeforeLogout()
      await logout()
    } catch (err) {
      logoutError =
        serverErrorMessage(err) ??
        t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' })
      return
    } finally {
      signingOut = false
    }

    try {
      onAfterLogout?.()
    } finally {
      onClose()
      navigate('/login')
    }
  }

  const handleDelete = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault()
    const userId = get(user)?.id
    const code = twoFactorCode.trim()
    if (!userId || loading || signingOut || (requireTwoFactorOnDelete && !code)) return
    const data = requireTwoFactorOnDelete ? { password, twoFactorCode: code } : { password }
    const generation = deleteGeneration
    let requestSent = false
    deletePhase = 'before'
    error = ''
    try {
      if (onBeforeDelete) await onBeforeDelete()
      if (generation !== deleteGeneration || get(user)?.id !== userId) return
      requestSent = true
      deletePhase = 'request'
      await http.delete(`/api/users/${userId}`, { data })
      await logout()
      onClose()
      navigate('/login')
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
  }
</script>

{#if $user}
  <section class={cm.cn(cm.stack(3), className)}>
    <Button color="error" fullWidth onClick={handleLogout} data-mol-id="user-menu-logout">
      {t('settings.logOut', undefined, { defaultValue: 'Sign out' })}
    </Button>
    <Button
      variant="ghost"
      fullWidth
      onClick={() => (showModal = true)}
      data-mol-id="user-menu-delete-account"
    >
      {t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
    </Button>
    {#if logoutError}
      <Alert status="error">{logoutError}</Alert>
    {/if}
    {#if typeof children === 'function'}
      {@render children?.()}
    {:else if children !== undefined && children !== null}
      {children}
    {/if}
  </section>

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
    <form onsubmit={handleDelete} class={cm.stack(4)}>
      <div>
        <label for="delete-pw" class={cm.formLabel}>
          {t('settings.deleteAccountModal.password', undefined, { defaultValue: 'Password' })}
        </label>
        <Input
          id="delete-pw"
          type="password"
          value={password}
          onChange={(e) => (password = (e.target as HTMLInputElement).value)}
          required
        />
      </div>
      {#if requireTwoFactorOnDelete}
        <div>
          <label for="delete-two-factor-code" class={cm.formLabel}>
            {t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })}
          </label>
          <Input
            id="delete-two-factor-code"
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

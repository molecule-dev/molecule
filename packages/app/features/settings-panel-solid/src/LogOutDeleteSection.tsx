/**
 * The bottom actions section: sign out and delete account.
 *
 * @module
 */

import { createSignal, type JSX, onCleanup, Show } from 'solid-js'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { useAuth, useHttpClient, useRouter, useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Button, Input, Modal } from '@molecule/app-ui-solid'

import { useSettingsPanelContext } from './context.js'
import type { LogOutDeleteSectionProps } from './types.js'

/**
 * Bottom actions section — Log out + Delete account.
 *
 * Owns the delete-account modal internally (the trigger lives in the
 * same section so the modal lives here too). Reads `onClose` from
 * the `<SettingsContainer>` context to dismiss the panel after either
 * action and navigates to `/login`.
 *
 * @param props - Component props.
 * @returns The bottom actions section.
 */
export function LogOutDeleteSection(props: LogOutDeleteSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { navigate } = useRouter()
  const { user, logout } = useAuth<UserProfile>()
  const http = useHttpClient()
  const context = useSettingsPanelContext()

  const [showModal, setShowModal] = createSignal(false)
  const [password, setPassword] = createSignal('')
  const [twoFactorCode, setTwoFactorCode] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  const [logoutError, setLogoutError] = createSignal('')
  let signingOut = false
  let deleteGeneration = 0
  onCleanup(() => {
    deleteGeneration++
  })

  const handleLogout = async (): Promise<void> => {
    if (signingOut || loading()) return
    signingOut = true
    setLogoutError('')
    try {
      if (props.onBeforeLogout) await props.onBeforeLogout()
      await logout()
      try {
        props.onAfterLogout?.()
      } finally {
        context.onClose()
        navigate('/login')
      }
    } catch (err) {
      setLogoutError(
        serverErrorMessage(err) ??
          t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' }),
      )
    } finally {
      signingOut = false
    }
  }

  const handleDelete = async (e: Event): Promise<void> => {
    e.preventDefault()
    const userId = user()?.id
    const code = twoFactorCode().trim()
    if (!userId || loading() || signingOut || (props.requireTwoFactorOnDelete && !code)) return
    const data = {
      password: password(),
      ...(props.requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
    }
    const generation = deleteGeneration
    setLoading(true)
    setError('')
    try {
      if (props.onBeforeDelete) await props.onBeforeDelete()
      if (generation !== deleteGeneration || user()?.id !== userId) return
      await http.delete(`/api/users/${userId}`, { data })
      await logout()
      context.onClose()
      navigate('/login')
    } catch (err) {
      if (generation !== deleteGeneration) return
      setError(
        serverErrorMessage(err) ??
          t('settings.failedToDeleteAccount', undefined, {
            defaultValue: 'Failed to delete account.',
          }),
      )
    } finally {
      setLoading(false)
    }
  }

  return (
    <Show when={Boolean(user())}>
      <section class={cm.cn(cm.stack(3), props.className)}>
        <Button
          color="error"
          fullWidth
          onClick={() => void handleLogout()}
          {...molIdProps('user-menu-logout')}
        >
          {t('settings.logOut', undefined, { defaultValue: 'Sign out' })}
        </Button>
        <Button
          variant="ghost"
          fullWidth
          onClick={() => setShowModal(true)}
          {...molIdProps('user-menu-delete-account')}
        >
          {t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
        </Button>
        <Show when={logoutError()}>
          <Alert status="error">{logoutError()}</Alert>
        </Show>
        {props.children}
      </section>

      <Modal
        open={showModal()}
        onClose={() => {
          deleteGeneration++
          setShowModal(false)
          setTwoFactorCode('')
        }}
        title={t('settings.deleteAccountModal.title', undefined, {
          defaultValue: 'Delete Account',
        })}
      >
        <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 4))}>
          {t('settings.deleteAccountModal.warning', undefined, {
            defaultValue: 'This action cannot be undone. Please enter your password to confirm.',
          })}
        </p>
        <Show when={error()}>
          <Alert status="error" className={cm.sp('mb', 4)}>
            {error()}
          </Alert>
        </Show>
        <form class={cm.stack(4)} onSubmit={(e) => void handleDelete(e)}>
          <div>
            <label for="delete-pw" class={cm.formLabel}>
              {t('settings.deleteAccountModal.password', undefined, { defaultValue: 'Password' })}
            </label>
            <Input
              id="delete-pw"
              type="password"
              value={password()}
              onChange={(e) => setPassword((e.target as HTMLInputElement).value)}
              required
            />
          </div>
          <Show when={props.requireTwoFactorOnDelete}>
            <div>
              <label for="delete-two-factor-code" class={cm.formLabel}>
                {t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })}
              </label>
              <Input
                id="delete-two-factor-code"
                {...molIdProps('delete-two-factor-code')}
                type="text"
                value={twoFactorCode()}
                onChange={(event) => setTwoFactorCode((event.target as HTMLInputElement).value)}
                autoComplete="one-time-code"
                required
              />
            </div>
          </Show>
          <Button type="submit" color="error" fullWidth loading={loading()}>
            {loading()
              ? t('settings.deleteAccountModal.deleting', undefined, {
                  defaultValue: 'Deleting...',
                })
              : t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
          </Button>
        </form>
      </Modal>
    </Show>
  )
}

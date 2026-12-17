/**
 * The bottom actions section: sign out and delete account.
 *
 * @module
 */

import { createEffect, createMemo, createSignal, type JSX, onCleanup, Show } from 'solid-js'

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
 * action and navigates to `redirectTo` (default `'/login'`).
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

  const userId = createMemo(() => user()?.id)
  const showDelete = (): boolean => props.showDelete !== false
  const redirectTo = (): string => props.redirectTo ?? '/login'

  const [showModal, setShowModal] = createSignal(false)
  const [confirmValue, setConfirmValue] = createSignal('')
  const [password, setPassword] = createSignal('')
  const [twoFactorCode, setTwoFactorCode] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  const [logoutError, setLogoutError] = createSignal('')
  let signingOut = false
  let deleteGeneration = 0

  createEffect(() => {
    userId()
    onCleanup(() => {
      deleteGeneration++
    })
  })

  const finish = (): void => {
    context.onClose()
    navigate(redirectTo())
  }

  const handleLogout = async (): Promise<void> => {
    if (signingOut || loading()) return
    signingOut = true
    setLogoutError('')
    let signedOut = false
    try {
      if (props.onBeforeLogout) await props.onBeforeLogout()
      if (props.onLogout) await props.onLogout()
      else await logout()
      signedOut = true
    } catch (err) {
      setLogoutError(
        serverErrorMessage(err) ??
          t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' }),
      )
    }
    if (!signedOut) {
      signingOut = false
      return
    }
    try {
      if (props.onAfterLogout) await props.onAfterLogout()
    } finally {
      signingOut = false
      finish()
    }
  }

  const handleDelete = async (e: Event): Promise<void> => {
    e.preventDefault()
    const currentUserId = userId()
    if (!currentUserId || loading() || signingOut) {
      return
    }
    const expectedConfirm = props.confirmText
    if (expectedConfirm) {
      const normalize = props.confirmNormalizer ?? ((value: string) => value.trim())
      if (normalize(confirmValue()) !== normalize(expectedConfirm)) {
        setError(
          props.confirmMismatchMessage ??
            t(
              'settings.deleteAccountModal.confirmMismatch',
              { value: expectedConfirm },
              { defaultValue: 'Confirmation text does not match.' },
            ),
        )
        return
      }
    }
    if (!password()) {
      setError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    const code = twoFactorCode().trim()
    if (props.requireTwoFactorOnDelete && !code) {
      setError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    const generation = deleteGeneration
    setLoading(true)
    setError('')
    let deleted = false
    try {
      if (props.onBeforeDelete) await props.onBeforeDelete()
      if (generation !== deleteGeneration || userId() !== currentUserId) return
      if (props.onDelete) {
        await props.onDelete({
          userId: currentUserId,
          password: password(),
          ...(props.requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
          ...(expectedConfirm ? { confirmation: confirmValue() } : {}),
        })
      } else {
        const passwordField = props.deletePasswordField ?? 'password'
        await http.delete(`/api/users/${currentUserId}`, {
          data: {
            [passwordField]: password(),
            ...(props.requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
          },
        })
      }
      if (props.onLogout) await props.onLogout()
      else await logout()
      deleted = true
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
    if (!deleted) return
    setShowModal(false)
    setConfirmValue('')
    setPassword('')
    setTwoFactorCode('')
    try {
      if (props.onAfterDelete) await props.onAfterDelete()
    } finally {
      finish()
    }
  }

  return (
    <Show when={Boolean(user())}>
      <section class={cm.cn(cm.stack(3), props.className)} data-mol-id={props.dataMolId}>
        <Button
          color="error"
          fullWidth
          onClick={() => void handleLogout()}
          {...molIdProps('user-menu-logout')}
        >
          {t('settings.logOut', undefined, { defaultValue: 'Sign out' })}
        </Button>
        <Show when={showDelete()}>
          <Button
            variant="ghost"
            fullWidth
            onClick={() => setShowModal(true)}
            {...molIdProps('user-menu-delete-account')}
          >
            {t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
          </Button>
        </Show>
        <Show when={logoutError()}>
          <Alert status="error">{logoutError()}</Alert>
        </Show>
        {props.children}
      </section>

      <Show when={showDelete()}>
        <Modal
          open={showModal()}
          onClose={() => {
            deleteGeneration++
            setShowModal(false)
            setConfirmValue('')
            setTwoFactorCode('')
            setError('')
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
          <form noValidate class={cm.stack(4)} onSubmit={(e) => void handleDelete(e)}>
            <Show when={props.confirmText}>
              {(expected) => (
                <div>
                  <Input
                    id="delete-confirm"
                    label={
                      props.confirmLabel ??
                      t(
                        'settings.deleteAccountModal.confirmLabel',
                        { value: expected() },
                        { defaultValue: 'Type {{value}} to confirm' },
                      )
                    }
                    type="text"
                    value={confirmValue()}
                    onChange={(e) => setConfirmValue((e.target as HTMLInputElement).value)}
                    autoComplete="off"
                    required
                    {...molIdProps('delete-confirm')}
                  />
                </div>
              )}
            </Show>
            <div>
              <Input
                id="delete-pw"
                label={t('settings.deleteAccountModal.password', undefined, {
                  defaultValue: 'Password',
                })}
                type="password"
                value={password()}
                onChange={(e) => setPassword((e.target as HTMLInputElement).value)}
                required
              />
            </div>
            <Show when={props.requireTwoFactorOnDelete}>
              <div>
                <Input
                  id="delete-two-factor-code"
                  label={t('settings.twoFactorCode', undefined, {
                    defaultValue: 'Authentication code',
                  })}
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
    </Show>
  )
}

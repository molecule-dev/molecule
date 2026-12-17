import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { useAuth, useHttpClient, useNavigate, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Alert, Button, Input, Modal } from '@molecule/app-ui-react'
import { Box, FormArea, Text } from '@molecule/app-ui-react/elements'

import { useSettingsPanelContext } from './context.js'

/** Input handed to a custom {@link LogOutDeleteSectionProps.onDelete} handler. */
export interface DeleteAccountInput {
  userId: string
  password: string
  twoFactorCode?: string
  confirmation?: string
}

/** Props for {@link LogOutDeleteSection}. */
export interface LogOutDeleteSectionProps {
  /** Additional content displayed after the account actions. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
  /** Awaited before an explicit sign-out. Reject to cancel it. */
  onBeforeLogout?: () => void | Promise<void>
  /**
   * Replaces the default `auth.logout()` call (for example, when another tab
   * already replaced the session and the caller wants to clear local state
   * without revoking the other tab's session).
   */
  onLogout?: () => void | Promise<void>
  /** Awaited after an explicit sign-out succeeds, before closing the panel and navigating. */
  onAfterLogout?: () => void | Promise<void>
  /** Route navigated to after signing out or deleting the account. Defaults to `'/login'`. */
  redirectTo?: string
  /** Show the delete-account trigger and modal. Defaults to `true`. */
  showDelete?: boolean
  /** Awaited before requesting account deletion. Reject or dismiss the dialog to cancel it. */
  onBeforeDelete?: () => void | Promise<void>
  /** Replaces the default `DELETE /api/users/:id` request. */
  onDelete?: (input: DeleteAccountInput) => void | Promise<void>
  /** Awaited after account deletion and session cleanup succeed, before closing the panel and navigating. */
  onAfterDelete?: () => void | Promise<void>
  /** Field name sent for the password in the default delete payload. Defaults to `'password'`. */
  deletePasswordField?: string
  /** Require the user to type this exact string (for example, their username) before deleting. */
  confirmText?: string
  /** Label for the typed-confirmation input when `confirmText` is set. */
  confirmLabel?: string
  /** Error shown when the typed confirmation does not match `confirmText`. */
  confirmMismatchMessage?: string
  /** Normalizer applied to both the typed input and `confirmText` before comparing. Defaults to `.trim()`. */
  confirmNormalizer?: (value: string) => string
  /** Require a code verified by the app's account deletion endpoint. */
  requireTwoFactorOnDelete?: boolean
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/**
 * Bottom actions section — Log out + Delete account.
 *
 * Owns the delete-account modal internally (the trigger lives in the
 * same section so the modal lives here too). Reads `onClose` from
 * the `<SettingsContainer>` context to dismiss the panel after either
 * action and navigates to `redirectTo` (default `'/login'`).
 */
export function LogOutDeleteSection({
  children,
  className,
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
}: LogOutDeleteSectionProps = {}): JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { user, logout } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { onClose } = useSettingsPanelContext()
  const userId = user?.id

  const [showModal, setShowModal] = useState(false)
  const [confirmValue, setConfirmValue] = useState('')
  const [password, setPassword] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [signingOut, setSigningOut] = useState(false)
  const [logoutError, setLogoutError] = useState('')
  const deleteDialog = useRef(0)

  useEffect(() => {
    return () => {
      deleteDialog.current += 1
    }
  }, [userId])

  const finish = (): void => {
    onClose()
    navigate(redirectTo)
  }

  const handleLogout = async (): Promise<void> => {
    if (signingOut) return
    setSigningOut(true)
    setLogoutError('')
    let signedOut = false
    try {
      if (onBeforeLogout) await onBeforeLogout()
      if (onLogout) await onLogout()
      else await logout()
      signedOut = true
    } catch (err) {
      setLogoutError(
        serverErrorMessage(err) ??
          t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' }),
      )
    }
    if (!signedOut) {
      setSigningOut(false)
      return
    }
    try {
      if (onAfterLogout) await onAfterLogout()
    } finally {
      setSigningOut(false)
      finish()
    }
  }

  const handleDelete = async (e: KitEvent): Promise<void> => {
    e.preventDefault()
    if (!userId || loading) return
    if (confirmText) {
      const normalize = confirmNormalizer ?? ((value: string) => value.trim())
      if (normalize(confirmValue) !== normalize(confirmText)) {
        setError(
          confirmMismatchMessage ??
            t(
              'settings.deleteAccountModal.confirmMismatch',
              { value: confirmText },
              { defaultValue: 'Confirmation text does not match.' },
            ),
        )
        return
      }
    }
    if (!password) {
      setError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    const code = twoFactorCode.trim()
    if (requireTwoFactorOnDelete && !code) {
      setError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    const dialog = deleteDialog.current
    setLoading(true)
    setError('')
    let deleted = false
    try {
      if (onBeforeDelete) await onBeforeDelete()
      if (dialog !== deleteDialog.current) return
      if (onDelete) {
        await onDelete({
          userId,
          password,
          ...(requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
          ...(confirmText ? { confirmation: confirmValue } : {}),
        })
      } else {
        await http.delete(`/api/users/${userId}`, {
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
      if (dialog !== deleteDialog.current) return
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
      if (onAfterDelete) await onAfterDelete()
    } finally {
      finish()
    }
  }

  if (!user) return null

  return (
    <>
      <Box as="section" className={cm.cn(cm.stack(3), className)} data-mol-id={dataMolId}>
        <Button color="error" fullWidth onClick={handleLogout} data-mol-id="user-menu-logout">
          {t('settings.logOut', undefined, { defaultValue: 'Sign out' })}
        </Button>
        {showDelete && (
          <Button
            variant="ghost"
            fullWidth
            onClick={() => setShowModal(true)}
            data-mol-id="user-menu-delete-account"
          >
            {t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
          </Button>
        )}
        {logoutError ? <Alert status="error">{logoutError}</Alert> : null}
        {children}
      </Box>

      {showDelete && (
        <Modal
          open={showModal}
          onClose={() => {
            deleteDialog.current += 1
            setShowModal(false)
            setConfirmValue('')
            setTwoFactorCode('')
            setError('')
          }}
          title={t('settings.deleteAccountModal.title', undefined, {
            defaultValue: 'Delete Account',
          })}
        >
          <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 4))}>
            {t('settings.deleteAccountModal.warning', undefined, {
              defaultValue: 'This action cannot be undone. Please enter your password to confirm.',
            })}
          </Text>
          {error && (
            <Alert status="error" className={cm.sp('mb', 4)}>
              {error}
            </Alert>
          )}
          <FormArea as="form" noValidate onSubmit={handleDelete} className={cm.stack(4)}>
            {confirmText ? (
              <Box as="div">
                <Input
                  id="delete-confirm"
                  label={
                    confirmLabel ??
                    t(
                      'settings.deleteAccountModal.confirmLabel',
                      { value: confirmText },
                      { defaultValue: 'Type {{value}} to confirm' },
                    )
                  }
                  type="text"
                  value={confirmValue}
                  onChange={({ target }) => {
                    if (target && 'value' in target && typeof target.value === 'string') {
                      setConfirmValue(target.value)
                    }
                  }}
                  autoComplete="off"
                  required
                  data-mol-id="delete-confirm"
                />
              </Box>
            ) : null}
            <Box as="div">
              <Input
                id="delete-pw"
                label={t('settings.deleteAccountModal.password', undefined, {
                  defaultValue: 'Password',
                })}
                type="password"
                value={password}
                onChange={({ target }) => {
                  if (target && 'value' in target && typeof target.value === 'string') {
                    setPassword(target.value)
                  }
                }}
                required
              />
            </Box>
            {requireTwoFactorOnDelete && (
              <Box as="div">
                <Input
                  id="delete-two-factor-code"
                  label={t('settings.twoFactorCode', undefined, {
                    defaultValue: 'Authentication code',
                  })}
                  type="text"
                  value={twoFactorCode}
                  onChange={({ target }) => {
                    if (target && 'value' in target && typeof target.value === 'string') {
                      setTwoFactorCode(target.value)
                    }
                  }}
                  autoComplete="one-time-code"
                  required
                  data-mol-id="delete-two-factor-code"
                />
              </Box>
            )}
            <Button type="submit" color="error" fullWidth loading={loading}>
              {loading
                ? t('settings.deleteAccountModal.deleting', undefined, {
                    defaultValue: 'Deleting...',
                  })
                : t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
            </Button>
          </FormArea>
        </Modal>
      )}
    </>
  )
}

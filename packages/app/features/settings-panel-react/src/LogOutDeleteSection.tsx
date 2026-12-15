import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { useAuth, useHttpClient, useNavigate, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Alert, Button, Input, Modal } from '@molecule/app-ui-react'
import { Box, FormArea, Text } from '@molecule/app-ui-react/elements'

import { useSettingsPanelContext } from './context.js'

/** Props for {@link LogOutDeleteSection}. */
export interface LogOutDeleteSectionProps {
  /** Additional content displayed after the account actions. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
  /** Awaited before an explicit sign-out. Reject to cancel it. */
  onBeforeLogout?: () => void | Promise<void>
  /** Called after an explicit sign-out succeeds, before closing the panel. */
  onAfterLogout?: () => void
  /** Awaited before requesting account deletion. Reject or dismiss the dialog to cancel it. */
  onBeforeDelete?: () => void | Promise<void>
  /** Require a code verified by the app's account deletion endpoint. */
  requireTwoFactorOnDelete?: boolean
}

/**
 * Bottom actions section — Log out + Delete account.
 *
 * Owns the delete-account modal internally (the trigger lives in the
 * same section so the modal lives here too). Reads `onClose` from
 * the `<SettingsContainer>` context to dismiss the panel after either
 * action and navigates to `/login`.
 */
export function LogOutDeleteSection({
  children,
  className,
  onBeforeLogout,
  onAfterLogout,
  onBeforeDelete,
  requireTwoFactorOnDelete = false,
}: LogOutDeleteSectionProps = {}): JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { user, logout } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { onClose } = useSettingsPanelContext()
  const userId = user?.id

  const [showModal, setShowModal] = useState(false)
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
    navigate('/login')
  }

  const handleLogout = async (): Promise<void> => {
    if (signingOut) return
    setSigningOut(true)
    setLogoutError('')
    try {
      if (onBeforeLogout) await onBeforeLogout()
      await logout()
    } catch (err) {
      setLogoutError(
        serverErrorMessage(err) ??
          t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' }),
      )
      return
    } finally {
      setSigningOut(false)
    }
    try {
      onAfterLogout?.()
    } finally {
      finish()
    }
  }

  const handleDelete = async (e: KitEvent): Promise<void> => {
    e.preventDefault()
    const code = twoFactorCode.trim()
    if (!userId || loading || (requireTwoFactorOnDelete && !code)) return
    const dialog = deleteDialog.current
    setLoading(true)
    setError('')
    try {
      if (onBeforeDelete) await onBeforeDelete()
      if (dialog !== deleteDialog.current) return
      await http.delete(`/api/users/${userId}`, {
        data: { password, ...(requireTwoFactorOnDelete ? { twoFactorCode: code } : {}) },
      })
      await logout()
      finish()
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
  }

  if (!user) return null

  return (
    <>
      <Box as="section" className={cm.cn(cm.stack(3), className)}>
        <Button color="error" fullWidth onClick={handleLogout} data-mol-id="user-menu-logout">
          {t('settings.logOut', undefined, { defaultValue: 'Sign out' })}
        </Button>
        <Button
          variant="ghost"
          fullWidth
          onClick={() => setShowModal(true)}
          data-mol-id="user-menu-delete-account"
        >
          {t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })}
        </Button>
        {logoutError ? <Alert status="error">{logoutError}</Alert> : null}
        {children}
      </Box>

      <Modal
        open={showModal}
        onClose={() => {
          deleteDialog.current += 1
          setShowModal(false)
          setTwoFactorCode('')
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
        <FormArea as="form" onSubmit={handleDelete} className={cm.stack(4)}>
          <Box as="div">
            <Text as="label" htmlFor="delete-pw" className={cm.formLabel}>
              {t('settings.deleteAccountModal.password', undefined, { defaultValue: 'Password' })}
            </Text>
            <Input
              id="delete-pw"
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
              <Text as="label" htmlFor="delete-two-factor-code" className={cm.formLabel}>
                {t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })}
              </Text>
              <Input
                id="delete-two-factor-code"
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
    </>
  )
}

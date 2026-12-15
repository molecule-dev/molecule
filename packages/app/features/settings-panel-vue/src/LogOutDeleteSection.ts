/**
 * Vue bottom actions section: Log out + Delete account over the container's
 * panel context.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `LogOutDeleteSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import { defineComponent, h, onUnmounted, type PropType, type Ref, ref, type VNodeChild } from 'vue'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Input, Modal } from '@molecule/app-ui-vue'
import { toChildArray, useAuth, useHttpClient, useRouter, useTranslation } from '@molecule/app-vue'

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
 * @returns The log out / delete account section component.
 */
export const LogOutDeleteSection = defineComponent({
  name: 'LogOutDeleteSection',
  props: {
    children: null,
    className: String,
    onBeforeLogout: Function as PropType<LogOutDeleteSectionProps['onBeforeLogout']>,
    onAfterLogout: Function as PropType<LogOutDeleteSectionProps['onAfterLogout']>,
    onBeforeDelete: Function as PropType<LogOutDeleteSectionProps['onBeforeDelete']>,
    requireTwoFactorOnDelete: Boolean,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const router = useRouter()
    const { user, logout } = useAuth<UserProfile>()
    const http = useHttpClient()
    const { onClose } = useSettingsPanelContext()

    const showModal: Ref<boolean> = ref(false)
    const password: Ref<string> = ref('')
    const twoFactorCode = ref('')
    const loading: Ref<boolean> = ref(false)
    const error: Ref<string> = ref('')
    const logoutError = ref('')
    let signingOut = false
    let deleteGeneration = 0
    onUnmounted(() => {
      deleteGeneration++
    })

    /** Signs out, dismisses the panel and returns to the login route. */
    const handleLogout = async (): Promise<void> => {
      if (signingOut || loading.value) return
      signingOut = true
      logoutError.value = ''
      try {
        if (props.onBeforeLogout) await props.onBeforeLogout()
        await logout()
        try {
          props.onAfterLogout?.()
        } finally {
          onClose()
          router.navigate('/login')
        }
      } catch (err) {
        logoutError.value =
          serverErrorMessage(err) ??
          t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' })
      } finally {
        signingOut = false
      }
    }

    /**
     * Submits the delete-account form; a refusal shows the server's message
     * and keeps the modal open.
     *
     * @param event - The native form submit event.
     */
    const handleDelete = async (event: Event): Promise<void> => {
      event.preventDefault()
      const userId = user.value?.id
      const code = twoFactorCode.value.trim()
      if (!userId || loading.value || signingOut || (props.requireTwoFactorOnDelete && !code))
        return
      const data = {
        password: password.value,
        ...(props.requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
      }
      const generation = deleteGeneration
      loading.value = true
      error.value = ''
      try {
        if (props.onBeforeDelete) await props.onBeforeDelete()
        if (generation !== deleteGeneration || user.value?.id !== userId) return
        await http.delete(`/api/users/${userId}`, { data })
        await logout()
        onClose()
        router.navigate('/login')
      } catch (err) {
        if (generation !== deleteGeneration) return
        error.value =
          serverErrorMessage(err) ??
          t('settings.failedToDeleteAccount', undefined, {
            defaultValue: 'Failed to delete account.',
          })
      } finally {
        loading.value = false
      }
    }

    return (): VNodeChild => {
      if (!user.value) return null
      return [
        h('section', { class: cm.cn(cm.stack(3), props.className) }, [
          h(
            Button,
            {
              color: 'error',
              fullWidth: true,
              onClick: () => void handleLogout(),
              'data-mol-id': 'user-menu-logout',
            },
            () => [t('settings.logOut', undefined, { defaultValue: 'Sign out' })],
          ),
          h(
            Button,
            {
              variant: 'ghost',
              fullWidth: true,
              onClick: () => (showModal.value = true),
              'data-mol-id': 'user-menu-delete-account',
            },
            () => [t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' })],
          ),
          ...(logoutError.value ? [h(Alert, { status: 'error' }, () => [logoutError.value])] : []),
          ...toChildArray(slots.default ? slots.default() : props.children),
        ]),
        h(
          Modal,
          {
            open: showModal.value,
            onClose: () => {
              deleteGeneration++
              showModal.value = false
              twoFactorCode.value = ''
            },
            title: t('settings.deleteAccountModal.title', undefined, {
              defaultValue: 'Delete Account',
            }),
          },
          {
            default: () => [
              h('p', { class: cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 4)) }, [
                t('settings.deleteAccountModal.warning', undefined, {
                  defaultValue:
                    'This action cannot be undone. Please enter your password to confirm.',
                }),
              ]),
              error.value
                ? h(Alert, { status: 'error', className: cm.sp('mb', 4) }, () => [error.value])
                : null,
              h('form', { onSubmit: handleDelete, class: cm.stack(4) }, [
                h('div', [
                  h(
                    'label',
                    { for: 'delete-pw', class: cm.formLabel },
                    t('settings.deleteAccountModal.password', undefined, {
                      defaultValue: 'Password',
                    }),
                  ),
                  h(Input, {
                    id: 'delete-pw',
                    type: 'password',
                    value: password.value,
                    onChange: (e: Event) => (password.value = (e.target as HTMLInputElement).value),
                    required: true,
                  }),
                ]),
                ...(props.requireTwoFactorOnDelete
                  ? [
                      h('div', [
                        h('label', { for: 'delete-two-factor-code', class: cm.formLabel }, [
                          t('settings.twoFactorCode', undefined, {
                            defaultValue: 'Authentication code',
                          }),
                        ]),
                        h(Input, {
                          id: 'delete-two-factor-code',
                          'data-mol-id': 'delete-two-factor-code',
                          type: 'text',
                          value: twoFactorCode.value,
                          onChange: (event: Event) =>
                            (twoFactorCode.value = (event.target as HTMLInputElement).value),
                          autoComplete: 'one-time-code',
                          required: true,
                        }),
                      ]),
                    ]
                  : []),
                h(
                  Button,
                  { type: 'submit', color: 'error', fullWidth: true, loading: loading.value },
                  () => [
                    loading.value
                      ? t('settings.deleteAccountModal.deleting', undefined, {
                          defaultValue: 'Deleting...',
                        })
                      : t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' }),
                  ],
                ),
              ]),
            ],
          },
        ),
      ]
    }
  },
})

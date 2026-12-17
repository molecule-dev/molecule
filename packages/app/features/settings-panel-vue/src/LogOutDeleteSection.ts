/**
 * Vue bottom actions section: Log out + Delete account over the container's
 * panel context.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `LogOutDeleteSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import {
  defineComponent,
  h,
  onUnmounted,
  type PropType,
  type Ref,
  ref,
  type VNodeChild,
  watch,
} from 'vue'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Input, Modal } from '@molecule/app-ui-vue'
import { toChildArray, useAuth, useHttpClient, useRouter, useTranslation } from '@molecule/app-vue'

import { useSettingsPanelContext } from './context.js'
import type { LogOutDeleteSectionProps } from './types.js'

/** Input handed to a custom {@link LogOutDeleteSectionProps.onDelete} handler. */
export interface DeleteAccountInput {
  userId: string
  password: string
  twoFactorCode?: string
  confirmation?: string
}

/**
 * Reads the string value from an input change event.
 *
 * @param event - The DOM change/input event.
 * @returns The target's string value, or an empty string.
 */
function readInputValue(event: Event): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Bottom actions section — Log out + Delete account.
 *
 * Owns the delete-account modal internally (the trigger lives in the
 * same section so the modal lives here too). Reads `onClose` from
 * the `<SettingsContainer>` context to dismiss the panel after either
 * action and navigates to `redirectTo` (default `'/login'`).
 *
 * @returns The log out / delete account section component.
 */
export const LogOutDeleteSection = defineComponent({
  name: 'LogOutDeleteSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    onBeforeLogout: Function as PropType<LogOutDeleteSectionProps['onBeforeLogout']>,
    onLogout: Function as PropType<LogOutDeleteSectionProps['onLogout']>,
    onAfterLogout: Function as PropType<LogOutDeleteSectionProps['onAfterLogout']>,
    redirectTo: { type: String, default: '/login' },
    showDelete: { type: Boolean, default: true },
    onBeforeDelete: Function as PropType<LogOutDeleteSectionProps['onBeforeDelete']>,
    onDelete: Function as PropType<LogOutDeleteSectionProps['onDelete']>,
    onAfterDelete: Function as PropType<LogOutDeleteSectionProps['onAfterDelete']>,
    deletePasswordField: { type: String, default: 'password' },
    confirmText: String,
    confirmLabel: String,
    confirmMismatchMessage: String,
    confirmNormalizer: Function as PropType<LogOutDeleteSectionProps['confirmNormalizer']>,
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
    const confirmValue: Ref<string> = ref('')
    const password: Ref<string> = ref('')
    const twoFactorCode = ref('')
    const loading: Ref<boolean> = ref(false)
    const error: Ref<string> = ref('')
    const logoutError = ref('')
    let signingOut = false
    let deleteGeneration = 0

    watch(
      () => user.value?.id,
      () => {
        deleteGeneration++
      },
    )
    onUnmounted(() => {
      deleteGeneration++
    })

    /** Dismisses the panel and navigates to the configured redirect route. */
    const finish = (): void => {
      onClose()
      router.navigate(props.redirectTo)
    }

    /** Signs out, awaits `onAfterLogout`, dismisses the panel and navigates. */
    const handleLogout = async (): Promise<void> => {
      if (signingOut || loading.value) return
      signingOut = true
      logoutError.value = ''
      let signedOut = false
      try {
        if (props.onBeforeLogout) await props.onBeforeLogout()
        if (props.onLogout) await props.onLogout()
        else await logout()
        signedOut = true
      } catch (err) {
        logoutError.value =
          serverErrorMessage(err) ??
          t('settings.failedToLogout', undefined, { defaultValue: 'Failed to sign out.' })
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

    /**
     * Submits the delete-account form; a refusal shows the server's message
     * and keeps the modal open.
     *
     * @param event - The native form submit event.
     */
    const handleDelete = async (event: Event): Promise<void> => {
      event.preventDefault()
      const userId = user.value?.id
      if (!userId || loading.value || signingOut) return
      if (props.confirmText) {
        const normalize = props.confirmNormalizer ?? ((value: string) => value.trim())
        if (normalize(confirmValue.value) !== normalize(props.confirmText)) {
          error.value =
            props.confirmMismatchMessage ??
            t(
              'settings.deleteAccountModal.confirmMismatch',
              { value: props.confirmText },
              { defaultValue: 'Confirmation text does not match.' },
            )
          return
        }
      }
      if (!password.value) {
        error.value = t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        })
        return
      }
      const code = twoFactorCode.value.trim()
      if (props.requireTwoFactorOnDelete && !code) {
        error.value = t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        })
        return
      }
      const generation = deleteGeneration
      loading.value = true
      error.value = ''
      let deleted = false
      try {
        if (props.onBeforeDelete) await props.onBeforeDelete()
        if (generation !== deleteGeneration || user.value?.id !== userId) return
        if (props.onDelete) {
          await props.onDelete({
            userId,
            password: password.value,
            ...(props.requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
            ...(props.confirmText ? { confirmation: confirmValue.value } : {}),
          })
        } else {
          await http.delete(`/api/users/${userId}`, {
            data: {
              [props.deletePasswordField]: password.value,
              ...(props.requireTwoFactorOnDelete ? { twoFactorCode: code } : {}),
            },
          })
        }
        if (props.onLogout) await props.onLogout()
        else await logout()
        deleted = true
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
      if (!deleted) return
      showModal.value = false
      confirmValue.value = ''
      password.value = ''
      twoFactorCode.value = ''
      try {
        if (props.onAfterDelete) await props.onAfterDelete()
      } finally {
        finish()
      }
    }

    return (): VNodeChild => {
      if (!user.value) return null
      const section = h(
        'section',
        {
          class: cm.cn(cm.stack(3), props.className),
          'data-mol-id': props.dataMolId,
        },
        [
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
          ...(props.showDelete
            ? [
                h(
                  Button,
                  {
                    variant: 'ghost',
                    fullWidth: true,
                    onClick: () => (showModal.value = true),
                    'data-mol-id': 'user-menu-delete-account',
                  },
                  () => [
                    t('settings.deleteAccount', undefined, { defaultValue: 'Delete account' }),
                  ],
                ),
              ]
            : []),
          ...(logoutError.value ? [h(Alert, { status: 'error' }, () => [logoutError.value])] : []),
          ...toChildArray(slots.default ? slots.default() : props.children),
        ],
      )

      if (!props.showDelete) return [section]

      return [
        section,
        h(
          Modal,
          {
            open: showModal.value,
            onClose: () => {
              deleteGeneration++
              showModal.value = false
              confirmValue.value = ''
              twoFactorCode.value = ''
              error.value = ''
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
              h('form', { novalidate: true, onSubmit: handleDelete, class: cm.stack(4) }, [
                ...(props.confirmText
                  ? [
                      h('div', [
                        h(Input, {
                          id: 'delete-confirm',
                          label:
                            props.confirmLabel ??
                            t(
                              'settings.deleteAccountModal.confirmLabel',
                              { value: props.confirmText },
                              { defaultValue: 'Type {{value}} to confirm' },
                            ),
                          type: 'text',
                          value: confirmValue.value,
                          onChange: (event: Event) => (confirmValue.value = readInputValue(event)),
                          autoComplete: 'off',
                          required: true,
                          'data-mol-id': 'delete-confirm',
                        }),
                      ]),
                    ]
                  : []),
                h('div', [
                  h(Input, {
                    id: 'delete-pw',
                    label: t('settings.deleteAccountModal.password', undefined, {
                      defaultValue: 'Password',
                    }),
                    type: 'password',
                    value: password.value,
                    onChange: (event: Event) => (password.value = readInputValue(event)),
                    required: true,
                  }),
                ]),
                ...(props.requireTwoFactorOnDelete
                  ? [
                      h('div', [
                        h(Input, {
                          id: 'delete-two-factor-code',
                          label: t('settings.twoFactorCode', undefined, {
                            defaultValue: 'Authentication code',
                          }),
                          'data-mol-id': 'delete-two-factor-code',
                          type: 'text',
                          value: twoFactorCode.value,
                          onChange: (event: Event) => (twoFactorCode.value = readInputValue(event)),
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

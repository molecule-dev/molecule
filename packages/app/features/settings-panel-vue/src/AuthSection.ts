/**
 * Vue authentication section: the change-password modal and the TOTP
 * two-factor enrollment flow.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s `AuthSection` —
 * the same DOM, callbacks and service calls.
 *
 * @module
 */

import {
  computed,
  defineComponent,
  h,
  onMounted,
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
import { Alert, Button, Checkbox, Flex, Input, Modal } from '@molecule/app-ui-vue'
import {
  toChildArray,
  useAuth,
  useChangePassword,
  useHttpClient,
  useTranslation,
} from '@molecule/app-vue'

import { buildQrSvgDataUrl, isOtpAuthUrl } from './qr.js'
import { SettingsSection } from './SettingsSection.js'
import type { AuthSectionProps } from './types.js'

/** The enrollment payload `POST /users/:id/verify-two-factor` answers with. */
export interface TwoFactorSetup {
  QRImageUrl?: string
  keyUrl?: string
  secret?: string
}

/** Response body returned by two-factor enrollment. */
export interface TwoFactorResult {
  recoveryCodes?: string[]
  [key: string]: unknown
}

/** Input handed to a custom {@link AuthSectionProps.onChangePassword} handler. */
export interface ChangePasswordInput {
  currentPassword: string
  newPassword: string
  twoFactorCode?: string
}

/**
 * Reads the string value from an input change event.
 *
 * @param event - The DOM change/input event.
 * @returns The target's string value, or an empty string.
 */
function inputValue(event: Event): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Downloads plain text to the user's device when running in a browser DOM.
 *
 * @param filename - Suggested download file name.
 * @param content - UTF-8 plain text content.
 */
function triggerTextDownload(filename: string, content: string): void {
  const dom = (
    globalThis as {
      document?: {
        createElement: (tag: string) => { href: string; download: string; click: () => void }
      }
    }
  ).document
  if (!dom || typeof URL === 'undefined' || !URL.createObjectURL) return
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const a = dom.createElement('a')
    a.href = url
    a.download = filename
    a.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * Authentication section — change password (modal) + two-factor (TOTP) setup.
 *
 * Two-factor uses the real enrollment flow against the user resource's
 * `POST /users/:id/verify-two-factor` endpoint (`@molecule/api-two-factor`):
 * - Enable → `{action:'setup'}` returns a QR code + secret to scan into an
 *   authenticator app → user enters the 6-digit code → `{action:'enable', token}`.
 * - Disable → user enters a current code → `{action:'disable', token}`.
 * The current status is read from `/users/me`. (This replaces the previous
 * boolean toggle, which PATCHed `twoFactorEnabled` — a field the update
 * handler deliberately ignores — so it never actually enrolled 2FA.)
 *
 * Auto-hides for OAuth-only users (`user.oauthServer` truthy) since
 * password / 2FA wouldn't apply. Pass `:two-factor="false"` when the app's API
 * has no two-factor provider: it then serves no `verify-two-factor` route, so
 * the section shows only the password change and reads no 2FA status.
 *
 * Prop `twoFactor` (boolean, default true): show the two-factor row.
 *
 * @returns The authentication section component.
 */
export const AuthSection = defineComponent({
  name: 'AuthSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    /** Show the two-factor row; false when the API has no two-factor provider. */
    twoFactor: { type: Boolean, default: true },
    twoFactorEnabled: { type: Boolean, default: undefined },
    requirePasswordForTwoFactor: Boolean,
    requirePasswordForTwoFactorEnable: { type: Boolean, default: undefined },
    requirePasswordForTwoFactorDisable: { type: Boolean, default: undefined },
    requirePasswordForTwoFactorRegenerate: { type: Boolean, default: undefined },
    requirePasswordForTwoFactorSetup: { type: Boolean, default: true },
    allowRegenerateRecoveryCodes: { type: Boolean, default: undefined },
    autoSubmitTwoFactorCode: Boolean,
    minPasswordLength: Number,
    requireRecoveryAck: Boolean,
    recoveryCodesFilename: { type: String, default: 'recovery-codes.txt' },
    requireTwoFactorOnPasswordChange: {
      type: [Boolean, String] as PropType<boolean | 'when-enabled'>,
      default: false,
    },
    onChangePassword: Function as PropType<AuthSectionProps['onChangePassword']>,
    onTwoFactorSetup: Function as PropType<AuthSectionProps['onTwoFactorSetup']>,
    onTwoFactorEnable: Function as PropType<AuthSectionProps['onTwoFactorEnable']>,
    onTwoFactorDisable: Function as PropType<AuthSectionProps['onTwoFactorDisable']>,
    onTwoFactorRegenerate: Function as PropType<AuthSectionProps['onTwoFactorRegenerate']>,
    onTwoFactorEnabled: Function as PropType<AuthSectionProps['onTwoFactorEnabled']>,
    onTwoFactorRegenerated: Function as PropType<AuthSectionProps['onTwoFactorRegenerated']>,
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const { user } = useAuth<UserProfile>()
    const http = useHttpClient()
    const { status, error, changePassword, reset } = useChangePassword()

    const showModal: Ref<boolean> = ref(false)
    const currentPassword: Ref<string> = ref('')
    const newPassword: Ref<string> = ref('')
    const pwTwoFactorCode: Ref<string> = ref('')
    const pwPending: Ref<boolean> = ref(false)
    const pwError: Ref<string> = ref('')

    const fetchedTwoFactorEnabled: Ref<boolean> = ref(false)
    const twoFactorEnabled = computed(() =>
      props.twoFactorEnabled !== undefined ? props.twoFactorEnabled : fetchedTwoFactorEnabled.value,
    )
    const tfModal: Ref<null | 'enable' | 'disable' | 'regenerate' | 'recovery'> = ref(null)
    const tfSetup: Ref<TwoFactorSetup | null> = ref(null)
    const tfToken: Ref<string> = ref('')
    const tfPassword = ref('')
    const recoveryCodes = ref<string[]>([])
    const recoveryAcked: Ref<boolean> = ref(false)
    const recoveryAckError: Ref<boolean> = ref(false)
    const recoveryCopied: Ref<boolean> = ref(false)
    const tfLoading: Ref<boolean> = ref(false)
    const tfError: Ref<string> = ref('')
    let lastAutoSubmittedToken = ''

    // Read the persisted 2FA status from /users/me on mount (authenticated non-OAuth users only).
    let cancelled = false
    let statusLoadSeq = 0
    const loadTwoFactorStatus = (): void => {
      if (
        !props.twoFactor ||
        props.twoFactorEnabled !== undefined ||
        !user.value?.id ||
        user.value?.oauthServer
      )
        return
      const seq = ++statusLoadSeq
      http
        .get<{ props?: { twoFactorEnabled?: boolean }; twoFactorEnabled?: boolean }>(
          '/api/users/me',
        )
        .then((res) => {
          if (cancelled || seq !== statusLoadSeq) return
          const body = (res as { data?: Record<string, unknown> }).data ?? res
          const u = ((body as { props?: Record<string, unknown> }).props ?? body) as {
            twoFactorEnabled?: boolean
          }
          fetchedTwoFactorEnabled.value = Boolean(u?.twoFactorEnabled)
        })
        .catch((_error) => {
          // status read is best-effort; defaults to disabled
        })
    }

    onMounted(loadTwoFactorStatus)
    watch(
      [
        () => props.twoFactor,
        () => props.twoFactorEnabled,
        () => user.value?.id,
        () => Boolean(user.value?.oauthServer),
      ],
      loadTwoFactorStatus,
    )
    onUnmounted(() => {
      cancelled = true
    })

    const needsTwoFactorOnPasswordChange = computed(
      () =>
        props.requireTwoFactorOnPasswordChange === true ||
        (props.requireTwoFactorOnPasswordChange === 'when-enabled' && twoFactorEnabled.value),
    )
    const needPasswordOnEnable = computed(
      () => props.requirePasswordForTwoFactorEnable ?? props.requirePasswordForTwoFactor,
    )
    const needPasswordOnDisable = computed(() => props.requirePasswordForTwoFactorDisable ?? true)
    const needPasswordOnRegenerate = computed(
      () => props.requirePasswordForTwoFactorRegenerate ?? needPasswordOnDisable.value,
    )
    const showRegenerateRecoveryCodes = computed(
      () => props.allowRegenerateRecoveryCodes ?? Boolean(props.onTwoFactorRegenerate),
    )
    const needPasswordForActiveModal = computed(() =>
      tfModal.value === 'disable'
        ? needPasswordOnDisable.value
        : tfModal.value === 'regenerate'
          ? needPasswordOnRegenerate.value
          : needPasswordOnEnable.value,
    )
    const qrSrc = computed(
      () =>
        tfSetup.value?.QRImageUrl ||
        (tfSetup.value?.keyUrl ? buildQrSvgDataUrl(tfSetup.value.keyUrl) : ''),
    )
    const otpAuthHref = computed(() =>
      isOtpAuthUrl(tfSetup.value?.keyUrl) ? tfSetup.value.keyUrl.trim() : undefined,
    )

    /** Resets all two-factor modal state unconditionally. */
    const resetTfState = (): void => {
      tfModal.value = null
      tfSetup.value = null
      tfToken.value = ''
      tfPassword.value = ''
      recoveryCodes.value = []
      recoveryAcked.value = false
      recoveryAckError.value = false
      recoveryCopied.value = false
      tfError.value = ''
      lastAutoSubmittedToken = ''
    }

    /** Closes the two-factor modal unless recovery-code acknowledgment is required and unchecked. */
    const closeTf = (): void => {
      if (tfModal.value === 'recovery' && props.requireRecoveryAck && !recoveryAcked.value) {
        recoveryAckError.value = true
        return
      }
      resetTfState()
    }

    /**
     * Requests a two-factor setup seed (QR + secret), optionally gated by the current password.
     *
     * @param password - Optional current password when `requirePasswordForTwoFactorSetup` is set.
     */
    const requestSetup = async (password?: string): Promise<void> => {
      const userId = user.value?.id
      if (!userId) return
      tfError.value = ''
      tfLoading.value = true
      try {
        let data: TwoFactorSetup
        if (props.onTwoFactorSetup) {
          data = await props.onTwoFactorSetup(password ? { password } : {})
        } else {
          const res = await http.post<TwoFactorSetup>(`/api/users/${userId}/verify-two-factor`, {
            action: 'setup',
            ...(password ? { password } : {}),
          })
          data = ((res as { data?: TwoFactorSetup }).data ?? res) as TwoFactorSetup
        }
        tfSetup.value = data
      } catch (err) {
        tfError.value =
          serverErrorMessage(err) ??
          t('settings.twoFactorUnavailable', undefined, {
            defaultValue: 'Two-factor authentication is not available for this app.',
          })
      } finally {
        tfLoading.value = false
      }
    }

    /** Opens the enable modal and initiates setup unless a password confirmation step comes first. */
    const startEnable = async (): Promise<void> => {
      const userId = user.value?.id
      if (!userId) return
      tfError.value = ''
      tfSetup.value = null
      tfToken.value = ''
      tfPassword.value = ''
      lastAutoSubmittedToken = ''
      tfModal.value = 'enable'
      if (props.requirePasswordForTwoFactorSetup) return
      await requestSetup()
    }

    /**
     * Submits the entered code for the chosen action and transitions/closes the modal.
     *
     * @param action - `'enable'` turns two-factor on, `'disable'` off, `'regenerate'` replaces recovery codes.
     * @param tokenOverride - Optional token value overriding `tfToken` (used by auto-submit).
     */
    const submitTf = async (
      action: 'enable' | 'disable' | 'regenerate',
      tokenOverride?: string,
    ): Promise<void> => {
      const userId = user.value?.id
      const needPassword =
        action === 'disable'
          ? needPasswordOnDisable.value
          : action === 'regenerate'
            ? needPasswordOnRegenerate.value
            : needPasswordOnEnable.value
      const token = (tokenOverride ?? tfToken.value).trim()
      if (!userId || tfLoading.value) return
      if (!token) {
        tfError.value = t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        })
        return
      }
      if (needPassword && !tfPassword.value) {
        tfError.value = t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        })
        return
      }
      tfError.value = ''
      tfLoading.value = true
      let result: TwoFactorResult | undefined
      try {
        if (action === 'enable' && props.onTwoFactorEnable) {
          result =
            (await props.onTwoFactorEnable({
              token,
              ...(needPassword ? { password: tfPassword.value } : {}),
            })) ?? undefined
        } else if (action === 'disable' && props.onTwoFactorDisable) {
          await props.onTwoFactorDisable({
            token,
            ...(needPassword ? { password: tfPassword.value } : {}),
          })
        } else if (action === 'regenerate' && props.onTwoFactorRegenerate) {
          result =
            (await props.onTwoFactorRegenerate({
              token,
              ...(needPassword ? { password: tfPassword.value } : {}),
            })) ?? undefined
        } else {
          const response = await http.post<TwoFactorResult>(
            `/api/users/${userId}/verify-two-factor`,
            {
              action,
              token,
              ...(needPassword ? { password: tfPassword.value } : {}),
            },
          )
          result = response && 'data' in response ? response.data : response
        }
      } catch (err) {
        tfError.value =
          serverErrorMessage(err) ??
          t('settings.twoFactorInvalidCode', undefined, { defaultValue: 'Invalid code' })
        return
      } finally {
        tfLoading.value = false
      }
      if (cancelled || user.value?.id !== userId) return

      if (action === 'enable' || action === 'disable') {
        fetchedTwoFactorEnabled.value = action === 'enable'
      }
      resetTfState()
      if (
        (action === 'enable' || action === 'regenerate') &&
        Array.isArray(result?.recoveryCodes)
      ) {
        const codes = [...new Set(result.recoveryCodes.filter((code) => typeof code === 'string'))]
        if (codes.length > 0) {
          recoveryCodes.value = codes
          tfModal.value = 'recovery'
        }
      }
      if (action === 'enable') props.onTwoFactorEnabled?.(result)
      if (action === 'regenerate') props.onTwoFactorRegenerated?.(result)
    }

    /**
     * Submits the change-password form; uses `onChangePassword` or `PATCH /api/users/:id/password`
     * when a custom handler or 2FA code is required, otherwise delegates to `useChangePassword()`.
     *
     * @param event - The native form submit event.
     */
    const handleChangePassword = async (event: Event): Promise<void> => {
      event.preventDefault()
      if (pwPending.value || status.value === 'pending') return
      if (!currentPassword.value) {
        pwError.value = t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        })
        return
      }
      if (!newPassword.value) {
        pwError.value = t('settings.newPasswordRequired', undefined, {
          defaultValue: 'Enter a new password.',
        })
        return
      }
      if (props.minPasswordLength && newPassword.value.length < props.minPasswordLength) {
        pwError.value = t(
          'settings.passwordMinLength',
          { min: props.minPasswordLength },
          { defaultValue: 'Password must be at least {{min}} characters.' },
        )
        return
      }
      const code = pwTwoFactorCode.value.trim()
      if (needsTwoFactorOnPasswordChange.value && !code) {
        pwError.value = t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        })
        return
      }
      pwError.value = ''
      if (props.onChangePassword || needsTwoFactorOnPasswordChange.value) {
        const userId = user.value?.id
        if (!props.onChangePassword && !userId) return
        pwPending.value = true
        try {
          if (props.onChangePassword) {
            await props.onChangePassword({
              currentPassword: currentPassword.value,
              newPassword: newPassword.value,
              ...(needsTwoFactorOnPasswordChange.value ? { twoFactorCode: code } : {}),
            })
          } else {
            await http.patch(`/api/users/${userId}/password`, {
              currentPassword: currentPassword.value,
              newPassword: newPassword.value,
              twoFactorCode: code,
            })
          }
          showModal.value = false
          currentPassword.value = ''
          newPassword.value = ''
          pwTwoFactorCode.value = ''
          pwError.value = ''
          reset?.()
        } catch (err) {
          pwError.value =
            serverErrorMessage(err) ??
            t('settings.changePasswordModal.error', undefined, {
              defaultValue: 'Failed to change password.',
            })
        } finally {
          pwPending.value = false
        }
        return
      }
      try {
        await changePassword(currentPassword.value, newPassword.value)
        showModal.value = false
        currentPassword.value = ''
        newPassword.value = ''
        pwTwoFactorCode.value = ''
        reset()
      } catch (_error) {
        // Error tracked in hook state — useChangePassword surfaces it via `error`.
      }
    }

    return (): VNodeChild => {
      // Signed-out and OAuth-only users skip this section entirely.
      if (!user.value || user.value.oauthServer) return null

      const passwordErrorMessage =
        pwError.value ||
        (error.value
          ? error.value.message ||
            t('settings.changePasswordModal.error', undefined, {
              defaultValue: 'Failed to change password.',
            })
          : '')
      const passwordBusy = pwPending.value || status.value === 'pending'

      const autoSummary =
        props.summary ??
        (props.twoFactor
          ? twoFactorEnabled.value
            ? t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
            : t('status.off', undefined, { defaultValue: 'Off' })
          : undefined)

      const children: VNodeChild[] = [
        h(
          SettingsSection,
          {
            title: t('settings.authentication', undefined, { defaultValue: 'Authentication' }),
            className: props.className,
            dataMolId: props.dataMolId,
            variant: props.variant,
            collapsible: props.collapsible,
            defaultOpen: props.defaultOpen,
            open: props.open,
            onOpenChange: props.onOpenChange,
            summary: autoSummary,
          },
          {
            default: () => [
              h('div', { class: cm.stack(3) }, [
                h(
                  Button,
                  { variant: 'outline', size: 'sm', onClick: () => (showModal.value = true) },
                  () => [
                    t('settings.changePassword', undefined, { defaultValue: 'Change password' }),
                  ],
                ),
                props.twoFactor &&
                  h('div', { class: cm.stack(2) }, [
                    h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
                      h('span', { class: cm.textSize('sm') }, [
                        t('settings.twoFactor', undefined, {
                          defaultValue: 'Two-factor authentication',
                        }),
                      ]),
                      twoFactorEnabled.value
                        ? h(
                            'span',
                            { class: cm.cn(cm.textSize('xs'), cm.textSubtle, cm.shrink0) },
                            [t('settings.twoFactorOn', undefined, { defaultValue: 'On' })],
                          )
                        : null,
                    ]),
                    h(Flex, { align: 'center', wrap: 'wrap', gap: 'sm' }, () =>
                      twoFactorEnabled.value
                        ? [
                            showRegenerateRecoveryCodes.value
                              ? h(
                                  Button,
                                  {
                                    variant: 'outline',
                                    size: 'sm',
                                    onClick: () => {
                                      tfError.value = ''
                                      tfToken.value = ''
                                      tfPassword.value = ''
                                      lastAutoSubmittedToken = ''
                                      tfModal.value = 'regenerate'
                                    },
                                    'data-mol-id': 'two-factor-regenerate',
                                  },
                                  () => [
                                    t('settings.twoFactorRegenerate', undefined, {
                                      defaultValue: 'Regenerate',
                                    }),
                                  ],
                                )
                              : null,
                            h(
                              Button,
                              {
                                variant: 'outline',
                                size: 'sm',
                                onClick: () => {
                                  tfError.value = ''
                                  tfToken.value = ''
                                  tfPassword.value = ''
                                  lastAutoSubmittedToken = ''
                                  tfModal.value = 'disable'
                                },
                                'data-mol-id': 'two-factor-disable',
                              },
                              () => [
                                t('settings.twoFactorDisable', undefined, {
                                  defaultValue: 'Disable',
                                }),
                              ],
                            ),
                          ]
                        : [
                            h(
                              Button,
                              {
                                variant: 'outline',
                                size: 'sm',
                                onClick: () => void startEnable(),
                                'data-mol-id': 'two-factor-enable',
                              },
                              () => [
                                t('settings.twoFactorEnable', undefined, {
                                  defaultValue: 'Enable',
                                }),
                              ],
                            ),
                          ],
                    ),
                  ]),
              ]),
              ...toChildArray(slots.default ? slots.default() : props.children),
            ],
          },
        ),
        h(
          Modal,
          {
            open: showModal.value,
            onClose: () => {
              showModal.value = false
              pwTwoFactorCode.value = ''
              pwError.value = ''
              reset?.()
            },
            title: t('settings.changePasswordModal.title', undefined, {
              defaultValue: 'Change Password',
            }),
          },
          {
            default: () => [
              passwordErrorMessage
                ? h(Alert, { status: 'error', className: cm.sp('mb', 4) }, () => [
                    passwordErrorMessage,
                  ])
                : null,
              h('form', { novalidate: true, onSubmit: handleChangePassword, class: cm.stack(4) }, [
                h('div', [
                  h(Input, {
                    id: 'current-pw',
                    label: t('settings.changePasswordModal.currentPassword', undefined, {
                      defaultValue: 'Current Password',
                    }),
                    type: 'password',
                    value: currentPassword.value,
                    onChange: (e: Event) => (currentPassword.value = inputValue(e)),
                    autoComplete: 'current-password',
                    required: true,
                  }),
                ]),
                h('div', [
                  h(Input, {
                    id: 'new-pw',
                    label: t('settings.changePasswordModal.newPassword', undefined, {
                      defaultValue: 'New Password',
                    }),
                    type: 'password',
                    value: newPassword.value,
                    onChange: (e: Event) => (newPassword.value = inputValue(e)),
                    autoComplete: 'new-password',
                    required: true,
                  }),
                ]),
                ...(needsTwoFactorOnPasswordChange.value
                  ? [
                      h('div', [
                        h(Input, {
                          id: 'password-two-factor-code',
                          label: t('settings.twoFactorCode', undefined, {
                            defaultValue: 'Authentication code',
                          }),
                          type: 'text',
                          value: pwTwoFactorCode.value,
                          onChange: (e: Event) => (pwTwoFactorCode.value = inputValue(e)),
                          autoComplete: 'one-time-code',
                          required: true,
                          'data-mol-id': 'password-two-factor-code',
                        }),
                      ]),
                    ]
                  : []),
                h(Button, { type: 'submit', fullWidth: true, loading: passwordBusy }, () => [
                  passwordBusy
                    ? t('settings.changePasswordModal.changing', undefined, {
                        defaultValue: 'Changing...',
                      })
                    : t('settings.changePassword', undefined, {
                        defaultValue: 'Change password',
                      }),
                ]),
              ]),
            ],
          },
        ),
        props.twoFactor &&
          h(
            Modal,
            {
              open: tfModal.value !== null,
              onClose: closeTf,
              title:
                tfModal.value === 'recovery'
                  ? t('settings.twoFactorRecoveryCodesTitle', undefined, {
                      defaultValue: 'Recovery codes',
                    })
                  : tfModal.value === 'regenerate'
                    ? t('settings.twoFactorRegenerateTitle', undefined, {
                        defaultValue: 'Regenerate recovery codes',
                      })
                    : tfModal.value === 'disable'
                      ? t('settings.twoFactorDisableTitle', undefined, {
                          defaultValue: 'Disable two-factor authentication',
                        })
                      : t('settings.twoFactorEnableTitle', undefined, {
                          defaultValue: 'Enable two-factor authentication',
                        }),
            },
            {
              default: () => [
                tfError.value
                  ? h(Alert, { status: 'error', className: cm.sp('mb', 4) }, () => [tfError.value])
                  : null,
                tfModal.value === 'enable' &&
                props.requirePasswordForTwoFactorSetup &&
                !tfSetup.value
                  ? h(
                      'form',
                      {
                        novalidate: true,
                        onSubmit: (e: Event) => {
                          e.preventDefault()
                          if (tfLoading.value) return
                          if (!tfPassword.value) {
                            tfError.value = t('settings.currentPasswordRequired', undefined, {
                              defaultValue: 'Enter your current password.',
                            })
                            return
                          }
                          void requestSetup(tfPassword.value)
                        },
                        class: cm.stack(4),
                      },
                      [
                        h('div', [
                          h(Input, {
                            id: 'tf-setup-password',
                            label: t('settings.twoFactorPassword', undefined, {
                              defaultValue: 'Current password',
                            }),
                            type: 'password',
                            value: tfPassword.value,
                            onChange: (e: Event) => (tfPassword.value = inputValue(e)),
                            autoComplete: 'current-password',
                            required: true,
                            'data-mol-id': 'two-factor-setup-password',
                          }),
                        ]),
                        h(
                          Button,
                          { type: 'submit', fullWidth: true, loading: tfLoading.value },
                          () => [t('settings.continue', undefined, { defaultValue: 'Continue' })],
                        ),
                      ],
                    )
                  : null,
                tfModal.value === 'enable' && (qrSrc.value || tfSetup.value?.secret)
                  ? h('div', { class: cm.cn(cm.stack(3), cm.sp('mb', 4)) }, [
                      h('p', { class: cm.cn(cm.textSize('sm'), cm.textMuted) }, [
                        t('settings.twoFactorScan', undefined, {
                          defaultValue:
                            'Scan this QR code with your authenticator app, then enter the 6-digit code.',
                        }),
                      ]),
                      qrSrc.value
                        ? otpAuthHref.value
                          ? h(
                              'a',
                              {
                                href: otpAuthHref.value,
                                'aria-label': t('settings.twoFactorOpenAuthenticator', undefined, {
                                  defaultValue: 'Open in authenticator app',
                                }),
                                'data-mol-id': 'two-factor-qr-link',
                              },
                              [
                                h('img', {
                                  src: qrSrc.value,
                                  alt: t('settings.twoFactorQrAlt', undefined, {
                                    defaultValue: 'Two-factor QR code',
                                  }),
                                  class: cm.cn(cm.mxAuto, cm.maxW('xs')),
                                }),
                              ],
                            )
                          : h('img', {
                              src: qrSrc.value,
                              alt: t('settings.twoFactorQrAlt', undefined, {
                                defaultValue: 'Two-factor QR code',
                              }),
                              class: cm.cn(cm.mxAuto, cm.maxW('xs')),
                            })
                        : null,
                      tfSetup.value?.secret
                        ? h(
                            'p',
                            {
                              class: cm.cn(
                                cm.textSize('xs'),
                                cm.textSubtle,
                                cm.settingsPanelTwoFactorSecret,
                              ),
                            },
                            [tfSetup.value.secret],
                          )
                        : null,
                    ])
                  : null,
                ...(tfModal.value === 'recovery'
                  ? [
                      h('div', { class: cm.stack(4) }, [
                        h('p', { class: cm.cn(cm.textSize('sm'), cm.textMuted) }, [
                          t('settings.twoFactorRecoveryCodes', undefined, {
                            defaultValue:
                              'Save these recovery codes somewhere safe. Each code can be used once.',
                          }),
                        ]),
                        h(
                          'ul',
                          { role: 'list', class: cm.stack(1) },
                          recoveryCodes.value.map((code) =>
                            h('li', { key: code }, [h('code', { class: cm.textSize('sm') }, code)]),
                          ),
                        ),
                        h(Flex, { align: 'center', gap: 'sm', wrap: 'wrap' }, () => [
                          h(
                            Button,
                            {
                              variant: 'outline',
                              size: 'sm',
                              'data-mol-id': 'two-factor-recovery-copy',
                              onClick: () => {
                                const text = recoveryCodes.value.join('\n')
                                void navigator.clipboard
                                  ?.writeText(text)
                                  .then(() => {
                                    recoveryCopied.value = true
                                  })
                                  .catch((_err) => {
                                    // Clipboard unavailable in restricted context.
                                  })
                              },
                            },
                            () => [
                              recoveryCopied.value
                                ? t('settings.copied', undefined, { defaultValue: 'Copied' })
                                : t('settings.copyCodes', undefined, {
                                    defaultValue: 'Copy codes',
                                  }),
                            ],
                          ),
                          h(
                            Button,
                            {
                              variant: 'outline',
                              size: 'sm',
                              'data-mol-id': 'two-factor-recovery-download',
                              onClick: () =>
                                triggerTextDownload(
                                  props.recoveryCodesFilename,
                                  `${recoveryCodes.value.join('\n')}\n`,
                                ),
                            },
                            () => [
                              t('settings.downloadCodes', undefined, {
                                defaultValue: 'Download',
                              }),
                            ],
                          ),
                        ]),
                        ...(props.requireRecoveryAck
                          ? [
                              h(Checkbox, {
                                id: 'two-factor-recovery-ack',
                                checked: recoveryAcked.value,
                                onCheckedChange: (checked: boolean) => {
                                  recoveryAcked.value = checked
                                  if (checked) recoveryAckError.value = false
                                },
                                label: t('settings.twoFactorRecoveryAck', undefined, {
                                  defaultValue: 'I have saved these recovery codes in a safe place',
                                }),
                                'data-mol-id': 'two-factor-recovery-ack',
                              }),
                              recoveryAckError.value
                                ? h(
                                    'p',
                                    {
                                      role: 'alert',
                                      class: cm.cn(cm.textSize('xs'), cm.textError),
                                      'data-mol-id': 'two-factor-recovery-ack-error',
                                    },
                                    [
                                      t('settings.twoFactorRecoveryAckRequired', undefined, {
                                        defaultValue:
                                          'Please confirm that you have saved your recovery codes before closing.',
                                      }),
                                    ],
                                  )
                                : null,
                            ]
                          : []),
                        h(
                          Button,
                          {
                            fullWidth: true,
                            onClick: closeTf,
                            'data-mol-id': 'two-factor-recovery-done',
                          },
                          () => [t('settings.done', undefined, { defaultValue: 'Done' })],
                        ),
                      ]),
                    ]
                  : []),
                tfModal.value === 'disable' ||
                tfModal.value === 'regenerate' ||
                (tfModal.value === 'enable' && tfSetup.value)
                  ? h(
                      'form',
                      {
                        novalidate: true,
                        onSubmit: (e: Event) => {
                          e.preventDefault()
                          void submitTf(
                            tfModal.value === 'disable'
                              ? 'disable'
                              : tfModal.value === 'regenerate'
                                ? 'regenerate'
                                : 'enable',
                          )
                        },
                        class: cm.stack(4),
                      },
                      [
                        h('div', [
                          h(Input, {
                            id: 'tf-token',
                            label: t('settings.twoFactorCode', undefined, {
                              defaultValue: 'Authentication code',
                            }),
                            type: 'text',
                            value: tfToken.value,
                            onChange: (e: Event) => {
                              const next = inputValue(e)
                              tfToken.value = next
                              const trimmed = next.trim()
                              if (!/^\d{6}$/.test(trimmed)) {
                                lastAutoSubmittedToken = ''
                                return
                              }
                              if (
                                props.autoSubmitTwoFactorCode &&
                                !tfLoading.value &&
                                (!needPasswordForActiveModal.value ||
                                  tfPassword.value.length > 0) &&
                                lastAutoSubmittedToken !== trimmed
                              ) {
                                lastAutoSubmittedToken = trimmed
                                void submitTf(
                                  tfModal.value === 'disable'
                                    ? 'disable'
                                    : tfModal.value === 'regenerate'
                                      ? 'regenerate'
                                      : 'enable',
                                  trimmed,
                                )
                              }
                            },
                            autoComplete: 'one-time-code',
                            required: true,
                          }),
                        ]),
                        ...(needPasswordForActiveModal.value
                          ? [
                              h('div', [
                                h(Input, {
                                  id: 'tf-password',
                                  label: t('settings.twoFactorPassword', undefined, {
                                    defaultValue: 'Current password',
                                  }),
                                  'data-mol-id': 'two-factor-password',
                                  type: 'password',
                                  value: tfPassword.value,
                                  onChange: (event: Event) =>
                                    (tfPassword.value = inputValue(event)),
                                  autoComplete: 'current-password',
                                  required: true,
                                }),
                              ]),
                            ]
                          : []),
                        h(
                          Button,
                          {
                            type: 'submit',
                            color: tfModal.value === 'disable' ? 'error' : undefined,
                            fullWidth: true,
                            loading: tfLoading.value,
                          },
                          () => [
                            tfModal.value === 'disable'
                              ? t('settings.twoFactorDisable', undefined, {
                                  defaultValue: 'Disable',
                                })
                              : tfModal.value === 'regenerate'
                                ? t('settings.twoFactorRegenerate', undefined, {
                                    defaultValue: 'Regenerate',
                                  })
                                : t('settings.twoFactorVerify', undefined, {
                                    defaultValue: 'Verify & enable',
                                  }),
                          ],
                        ),
                      ],
                    )
                  : null,
              ],
            },
          ),
      ]
      return children
    }
  },
})

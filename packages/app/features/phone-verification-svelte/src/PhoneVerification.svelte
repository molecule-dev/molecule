<!--
  PhoneVerification: composable phone verification status row paired with
  `PhoneVerificationModal`.

  Displays the user's current phone number (or "Not set"), a verified/unverified
  status badge, and a trigger button that opens the two-step SMS verification
  modal. Pass `children` to compose extra help text or status notes beside the
  row.
-->
<script lang="ts">
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Badge, Button, Flex } from '@molecule/app-ui-svelte'

  import PhoneVerificationModal from './PhoneVerificationModal.svelte'
  import type { PhoneVerificationProps } from './types.js'

  const {
    phone,
    verified = false,
    requirePasswordOnChange = false,
    requireTwoFactorOnChange = false,
    codeLength = 6,
    autoSubmitCode = true,
    requestEndpoint = '/api/phone-verification/request',
    confirmEndpoint = '/api/phone-verification/confirm',
    onRequestCode,
    onConfirmCode,
    onVerified,
    disabled = false,
    className,
    dataMolId,
    children,
  }: PhoneVerificationProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  let modalOpen = $state(false)

  const trimmedPhone = $derived(typeof phone === 'string' ? phone.trim() : '')
  const isVerified = $derived(Boolean(trimmedPhone && verified))
</script>

<div class={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId ?? 'phone-verification'}>
  <Flex align="center" justify="between" gap="sm">
    <div class={cm.stack(1)}>
      <Flex align="center" gap="xs">
        <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>
          {t('phoneVerification.label', undefined, { defaultValue: 'Phone number' })}
        </span>
        {#if trimmedPhone}
          <Badge
            color={isVerified ? 'success' : 'secondary'}
            size="sm"
            data-mol-id="phone-verification-status"
          >
            {isVerified
              ? t('phoneVerification.verified', undefined, { defaultValue: 'Verified' })
              : t('phoneVerification.unverified', undefined, { defaultValue: 'Not verified' })}
          </Badge>
        {/if}
      </Flex>
      <p class={cm.cn(cm.textSize('sm'), cm.textMuted)} data-mol-id="phone-verification-value">
        {trimmedPhone || t('phoneVerification.notSet', undefined, { defaultValue: 'Not set' })}
      </p>
    </div>

    <Button
      variant="outline"
      size="sm"
      {disabled}
      onClick={() => (modalOpen = true)}
      data-mol-id="phone-verification-trigger"
    >
      {isVerified
        ? t('phoneVerification.change', undefined, { defaultValue: 'Change phone' })
        : t('phoneVerification.verify', undefined, { defaultValue: 'Verify phone' })}
    </Button>
  </Flex>

  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}

  <PhoneVerificationModal
    open={modalOpen}
    onClose={() => (modalOpen = false)}
    initialPhone={isVerified ? '' : trimmedPhone}
    isChanging={isVerified}
    requirePassword={Boolean(isVerified && requirePasswordOnChange)}
    requireTwoFactor={Boolean(isVerified && requireTwoFactorOnChange)}
    {codeLength}
    {autoSubmitCode}
    {requestEndpoint}
    {confirmEndpoint}
    {onRequestCode}
    {onConfirmCode}
    {onVerified}
  />
</div>

<!--
  Host mounting `<SettingsContainer>` around `<AccountSection>` and `<LogOutDeleteSection>`.
-->
<script lang="ts">
  import { AccountSection, LogOutDeleteSection, SettingsContainer } from '../index.js'
  import type { AccountSectionProps, LogOutDeleteSectionProps } from '../types.js'

  const {
    onClose,
    account,
    logoutDelete,
  }: {
    onClose: () => void
    account: AccountSectionProps
    logoutDelete: LogOutDeleteSectionProps
  } = $props()
</script>

<SettingsContainer {onClose}>
  <AccountSection {...account} />
  <LogOutDeleteSection {...logoutDelete} />
</SettingsContainer>

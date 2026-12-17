<!--
  Host mounting `<SettingsContainer>` around `<LogOutDeleteSection>`.
-->
<script lang="ts">
  import { LogOutDeleteSection, SettingsContainer } from '../index.js'
  import type { LogOutDeleteSectionProps } from '../types.js'

  const { onClose, ...sectionProps }: LogOutDeleteSectionProps & { onClose: () => void } = $props()
</script>

<SettingsContainer {onClose}>
  <LogOutDeleteSection {...sectionProps} />
</SettingsContainer>

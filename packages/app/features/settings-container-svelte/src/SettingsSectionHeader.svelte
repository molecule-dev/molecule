<!--
  SettingsSectionHeader: header container for composing a `SettingsSection`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SettingsSectionHeaderProps } from './types.js'

  let { children, className, dataMolId }: SettingsSectionHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<header data-mol-id={dataMolId} class={cm.cn(cm.stack(1), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>

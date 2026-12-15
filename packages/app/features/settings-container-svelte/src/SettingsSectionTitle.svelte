<!--
  SettingsSectionTitle: heading element for composing a `SettingsSection`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SettingsSectionTitleProps } from './types.js'

  let { children, className, dataMolId }: SettingsSectionTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h2 data-mol-id={dataMolId} class={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h2>

<!--
  SettingsSectionFooter: footer action row for composing a `SettingsSection`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SettingsSectionFooterProps } from './types.js'

  let { children, className, dataMolId }: SettingsSectionFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<footer
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ justify: 'end', align: 'center', gap: 'sm' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</footer>

<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WeatherCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: WeatherCardHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ align: 'center', justify: 'between', gap: 'md' }),
    cm.weatherCardContent,
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>

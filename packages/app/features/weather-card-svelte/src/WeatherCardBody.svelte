<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WeatherCardBodyProps } from './types.js'

  let { children, className, dataMolId }: WeatherCardBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ align: 'baseline', gap: 'lg' }),
    cm.sp('mt', 8),
    cm.weatherCardContent,
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>

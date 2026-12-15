<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WeatherCardFooterProps } from './types.js'

  let { children, className, dataMolId }: WeatherCardFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.sp('mt', 10), cm.w('full'), cm.weatherCardContent, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>

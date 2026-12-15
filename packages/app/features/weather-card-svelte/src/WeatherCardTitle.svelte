<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WeatherCardTitleProps } from './types.js'

  let { children, className, dataMolId }: WeatherCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h2
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('2xl'), cm.fontWeight('semibold'), cm.weatherCardLocation, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h2>

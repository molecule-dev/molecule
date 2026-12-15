<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WeatherCardEyebrowProps } from './types.js'

  let { children, className, dataMolId }: WeatherCardEyebrowProps = $props()

  const cm = $derived(getClassMap())
</script>

<p
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.fontWeight('bold'),
    cm.textSize('xs'),
    cm.sp('mb', 1),
    cm.weatherCardEyebrow,
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>

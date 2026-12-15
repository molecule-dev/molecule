<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WeatherCardMetaProps } from './types.js'

  let { children, className, dataMolId }: WeatherCardMetaProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }),
    cm.sp('mt', 4),
    cm.weatherCardContent,
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>

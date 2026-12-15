<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContentPageShellHeroProps } from './types.js'

  let { children, className, dataMolId, containerSize = 'md' }: ContentPageShellHeroProps = $props()
  const cm = $derived(getClassMap())
</script>

<section
  data-mol-id={dataMolId}
  class={cm.cn(cm.legalPagesHero, cm.sp('px', 6), cm.sp('py', 16), className)}
  style="background: linear-gradient(135deg, color-mix(in srgb, var(--mol-color-primary) 14%, var(--mol-color-background)) 0%, var(--mol-color-background) 70%); border-bottom: 1px solid color-mix(in srgb, var(--mol-color-on-surface) 8%, transparent)"
>
  <div
    aria-hidden="true"
    class={cm.legalPagesHeroGlow}
    style="background: color-mix(in srgb, var(--mol-color-primary) 22%, transparent)"
  ></div>
  <div class={cm.cn(cm.container({ size: containerSize }), cm.legalPagesHeroContent)}>
    {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
  </div>
</section>

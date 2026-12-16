<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SettingsSectionProps } from './types.js'

  const { title, headingId, description, children, className, dataMolId }: SettingsSectionProps =
    $props()
  const cm = $derived(getClassMap())
</script>

<section
  class={cm.cn(className) || undefined}
  aria-labelledby={title && headingId ? headingId : undefined}
  data-mol-id={dataMolId}
>
  {#if title}
    <h3 id={headingId} class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>{title}</h3>
  {/if}
  {#if description}
    <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>{description}</p>
  {/if}
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</section>

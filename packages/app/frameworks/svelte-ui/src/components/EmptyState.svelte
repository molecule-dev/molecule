<!--
  EmptyState: the centered no-content placeholder with optional icon, title,
  description and action.
-->
<script lang="ts">
  import { PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { reactStyle } from '../style.js'
  import type { EmptyStateProps } from '../types.js'

  let {
    children,
    ref = $bindable(null),
    icon,
    title,
    description,
    action,
    className,
    style,
    testId,
    automationId,
    disabled: _disabled,
    ...rest
  }: EmptyStateProps = $props()

  const cm = $derived(getClassMap())
  const attributes = $derived(reactAttrs(withoutEvents(rest)))
  const resolvedTestId = $derived(testId ?? attributes['data-testid'])
  const resolvedMolId = $derived(automationId ?? attributes['data-mol-id'])
</script>

<div
  bind:this={ref}
  class={cm.cn(cm.emptyState, className)}
  use:reactStyle={style}
  {...attributes}
  use:spreadEvents={rest}
  data-testid={resolvedTestId}
  data-mol-id={resolvedMolId}
>
  {#if icon}<PresentWhileContent class={cm.emptyStateIcon}>{@render icon?.()}</PresentWhileContent
    >{/if}
  {#if title != null || children == null}<h2 class={cm.emptyStateTitle}>{title ?? ''}</h2>{/if}
  {#if description}<p class={cm.emptyStateDescription}>{description}</p>{/if}
  {#if action}<PresentWhileContent class={cm.emptyStateAction}
      >{@render action?.()}</PresentWhileContent
    >{/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>

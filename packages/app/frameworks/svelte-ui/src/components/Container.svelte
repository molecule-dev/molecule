<!-- Container: a max-width centered content wrapper. -->
<script lang="ts">
  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { reactStyle } from '../style.js'
  import type { ContainerProps } from '../types.js'
  import { getContainerClasses, getContainerCustomStyle } from './container.js'

  let {
    ref = $bindable(null),
    children,
    maxWidth = 'lg',
    centered = true,
    paddingX: _paddingX,
    className,
    style,
    testId,
    ...rest
  }: ContainerProps = $props()

  const containerClasses = $derived(getContainerClasses({ maxWidth, centered, className }))
  const containerStyle = $derived.by(() => {
    const custom = getContainerCustomStyle(maxWidth)
    return custom ? { ...custom, ...style } : style
  })
</script>

<div
  bind:this={ref}
  class={containerClasses}
  use:reactStyle={containerStyle}
  data-testid={testId}
  {...reactAttrs(withoutEvents(rest))}
  use:spreadEvents={rest}
>
  {@render children?.()}
</div>

<!-- Spacer: a sized empty block (or inline block) for whitespace control. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { reactStyle } from '../style.js'
  import type { SpacerProps } from '../types.js'

  let {
    ref = $bindable(null),
    size = 'md',
    horizontal,
    className,
    style,
    testId,
    ...rest
  }: SpacerProps = $props()

  const cm = $derived(getClassMap())
  const namedSizes = ['xs', 'sm', 'md', 'lg', 'xl'] as const
  const preset = $derived(namedSizes.find((token) => token === size))
  const spacerClasses = $derived(
    cm.cn(
      preset
        ? cm.spacer({ size: preset, horizontal: !!horizontal })
        : horizontal
          ? cm.displayInlineBlock
          : cm.displayBlock,
      className,
    ),
  )
  const sizeStyle = $derived(
    typeof size === 'number'
      ? horizontal
        ? { width: size, height: '1px' }
        : { height: size, width: '1px' }
      : typeof size === 'string' && !preset
        ? horizontal
          ? { width: size }
          : { height: size }
        : undefined,
  )
</script>

<div
  bind:this={ref}
  class={spacerClasses}
  use:reactStyle={{ ...style, ...sizeStyle }}
  data-testid={testId}
  {...reactAttrs(withoutEvents(rest))}
  use:spreadEvents={rest}
></div>

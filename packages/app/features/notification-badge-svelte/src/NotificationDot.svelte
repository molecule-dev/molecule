<!--
  NotificationDot: the Svelte counterpart of
  `@molecule/app-notification-badge-react`'s `NotificationDot` — a tiny unread
  / presence indicator. Same props (React names), same DOM for the same input;
  the dot's inline size and position are applied through the CSSOM exactly as
  React applies them.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'
  import { type CSSStyle, reactStyle } from '@molecule/app-ui-svelte'

  import type { NotificationDotProps } from './types.js'
  import { variantBackground } from './variantBackground.js'

  let {
    children,
    visible = true,
    variant = 'error',
    size = 8,
    position = 'inline',
    className,
  }: NotificationDotProps = $props()

  const cm = $derived(getClassMap())
  const classes = $derived(cm.cn(cm.roundedFull, variantBackground(cm, variant), className))
  const style = $derived.by((): CSSStyle =>
    position === 'corner'
      ? { position: 'absolute', top: '2px', right: '2px', width: `${size}px`, height: `${size}px` }
      : { display: 'inline-block', width: `${size}px`, height: `${size}px` },
  )
</script>

{#if visible}<span aria-hidden="true" class={classes} use:reactStyle={style}
    >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
  >{/if}

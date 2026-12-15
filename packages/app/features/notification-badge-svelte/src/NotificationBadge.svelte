<!--
  NotificationBadge: the Svelte counterpart of
  `@molecule/app-notification-badge-react`'s `NotificationBadge` — a small
  count pill with `max+` overflow handling. Same props (React names), same DOM
  for the same input; the pill's inline size is applied through the CSSOM
  exactly as React applies it.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'
  import { type CSSStyle, reactStyle } from '@molecule/app-ui-svelte'

  import type { NotificationBadgeProps } from './types.js'
  import { variantBackground } from './variantBackground.js'

  let {
    children,
    count,
    hideOnZero = true,
    max = 99,
    variant = 'error',
    className,
  }: NotificationBadgeProps = $props()

  const cm = $derived(getClassMap())
  const shown = $derived(!(hideOnZero && count <= 0))
  const display = $derived(count > max ? `${max}+` : String(count))
  const classes = $derived(
    cm.cn(
      cm.flex({ align: 'center', justify: 'center' }),
      cm.sp('px', 1),
      cm.roundedFull,
      cm.textSize('xs'),
      cm.fontWeight('bold'),
      variantBackground(cm, variant),
      className,
    ),
  )
  const style: CSSStyle = { minWidth: '20px', height: '20px' }
</script>

{#if shown}<span aria-label={String(count)} class={classes} use:reactStyle={style}
    >{display}{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
  >{/if}

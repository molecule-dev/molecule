<!--
  CollapsibleSection: the Svelte counterpart of
  `@molecule/app-collapsible-section-react`'s `CollapsibleSection` — expandable
  section with a clickable heading. Same props, same DOM for the same input;
  `title`, `badge` and `actions` are snippets (or plain strings), the body is
  the `children` snippet, and the heading level picks the rendered tag.
-->
<script lang="ts">
  import { PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { CollapsibleSectionProps } from './types.js'

  let {
    title,
    children,
    expanded,
    defaultExpanded,
    onExpandedChange,
    badge,
    actions,
    level,
    indicator,
    renderIndicator,
    keepMounted,
    className,
  }: CollapsibleSectionProps = $props()

  const cm = $derived(getClassMap())
  // React's `useState(defaultExpanded)`: the initial value only — a later
  // `defaultExpanded` write must not reset state the user changed.
  // svelte-ignore state_referenced_locally
  let internal = $state(defaultExpanded ?? false)
  /** React's `expanded ?? internal`. */
  const isOpen = $derived(expanded ?? internal)
  /** React's `h${level}`. */
  const heading = $derived(`h${level ?? 3}`)
  const isKeepMounted = $derived(keepMounted ?? false)
  const hasLegacyHeader = $derived(
    typeof title === 'string' ||
      Boolean(title) ||
      Boolean(badge) ||
      Boolean(actions) ||
      indicator !== undefined ||
      renderIndicator !== undefined ||
      expanded !== undefined ||
      defaultExpanded !== undefined ||
      onExpandedChange !== undefined ||
      level !== undefined ||
      keepMounted !== undefined,
  )

  /** Toggles expansion state, updating internal state when uncontrolled. */
  function toggle(): void {
    const next = !isOpen
    if (expanded === undefined) internal = next
    onExpandedChange?.(next)
  }
</script>

<section class={cm.cn(cm.stack(2), className)}>
  {#if hasLegacyHeader}
    <svelte:element this={heading}
      ><span
        class={cm.cn(
          cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
          cm.w('full'),
          cm.textSize('sm'),
          cm.fontWeight('semibold'),
        )}
        ><button
          type="button"
          onclick={toggle}
          aria-expanded={isOpen ? 'true' : 'false'}
          class={cm.cn(
            cm.flex({ align: 'center', gap: 'sm' }),
            cm.flex1,
            cm.sp('py', 2),
            cm.cursorPointer,
          )}
          style="text-align: left; background: transparent; border: none"
          >{#if renderIndicator}{@render renderIndicator?.(
              isOpen,
            )}{:else if indicator !== undefined}{#if indicator !== null}{#if typeof indicator === 'function'}{@render indicator?.()}{:else}{indicator}{/if}{/if}{:else}<span
              aria-hidden="true">{isOpen ? '▾' : '▸'}</span
            >{/if}<span
            >{#if typeof title === 'function'}{@render title?.()}{:else if title !== undefined}{title}{/if}</span
          >{#if badge}{#if typeof badge === 'function'}{@render badge?.()}{:else}{badge}{/if}{/if}</button
        >{#if actions}<PresentWhileContent tag="span" class={cm.shrink0}
            >{#if typeof actions === 'function'}{@render actions?.()}{:else}{actions}{/if}</PresentWhileContent
          >{/if}</span
      ></svelte:element
    >
    {#if isOpen || isKeepMounted}<div hidden={isKeepMounted && !isOpen ? true : undefined}>
        {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
      </div>{/if}
  {:else}{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}{/if}
</section>

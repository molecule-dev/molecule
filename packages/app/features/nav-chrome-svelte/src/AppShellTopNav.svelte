<!--
  AppShellTopNav: the Svelte counterpart of
  `@molecule/app-nav-chrome-react`'s `AppShellTopNav` — top bar with logo /
  items / right actions. Same props, same DOM for the same input; node props
  are snippets (or plain strings).
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { AppShellTopNavProps } from './types.js'

  let { children, logo, items, activeId, onItemClick, right, className }: AppShellTopNavProps =
    $props()

  const { t } = useTranslation()

  const cm = $derived(getClassMap())
  /** The centre nav region's accessible name (locale-reactive). */
  const navLabel = $derived(t('navChrome.aria.main', undefined, { defaultValue: 'Main' }))

  let composedSnippetPresent = $state<boolean>()
  let logoPresent = $state<boolean>()
  let rightPresent = $state<boolean>()
  const hasField = (value: AppShellTopNavProps['logo'], present?: boolean): boolean =>
    typeof value === 'function' ? present !== false : value != null && value !== ''
  const hasChildren = $derived(hasField(children, composedSnippetPresent))
  const hasLegacy = $derived(
    hasField(logo, logoPresent) ||
      (items != null && items.length > 0) ||
      hasField(right, rightPresent),
  )
  const showLegacy = $derived(!hasChildren || hasLegacy)
</script>

<header
  class={cm.cn(
    cm.flex({ align: 'center', justify: 'between', gap: 'md' }),
    cm.sp('px', 4),
    cm.sp('py', 3),
    className,
  )}
>
  {#if !hasChildren || logo != null || (items != null && items.length > 0) || right != null}
    <PresentWhileContent present={showLegacy} class={cm.flex({ align: 'center', gap: 'lg' })}>
      {#if typeof logo === 'function'}<ContentOrElse bind:present={logoPresent}
          >{@render logo?.()}</ContentOrElse
        >{:else if logo != null}{logo}{/if}
      {#if items && items.length > 0}
        <nav aria-label={navLabel} class={cm.flex({ align: 'center', gap: 'sm' })}>
          {#each items as it (it.id)}
            <button
              type="button"
              onclick={() => onItemClick?.(it)}
              disabled={!!it.disabled}
              aria-current={it.id === activeId ? 'page' : undefined}
              class={cm.cn(
                cm.flex({ align: 'center', gap: 'xs' }),
                cm.sp('px', 2),
                cm.sp('py', 1),
                cm.textSize('sm'),
                it.id === activeId ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
              )}
            >
              {#if typeof it.icon === 'function'}{@render it.icon?.()}{:else if it.icon != null}{it.icon}{/if}
              <span>
                {#if typeof it.label === 'function'}{@render it.label?.()}{:else}{it.label}{/if}
              </span>
              {#if typeof it.badge === 'function'}{@render it.badge?.()}{:else if it.badge != null}{it.badge}{/if}
            </button>
          {/each}
        </nav>
      {/if}
    </PresentWhileContent>
    <PresentWhileContent present={showLegacy} class={cm.flex({ align: 'center', gap: 'sm' })}>
      {#if typeof right === 'function'}<ContentOrElse bind:present={rightPresent}
          >{@render right?.()}</ContentOrElse
        >{:else if right != null}{right}{/if}
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}<ContentOrElse bind:present={composedSnippetPresent}
      >{@render children?.()}</ContentOrElse
    >{:else if children !== undefined && children !== null}{children}{/if}
</header>

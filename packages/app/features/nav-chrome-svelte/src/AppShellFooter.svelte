<!--
  AppShellFooter: the Svelte counterpart of
  `@molecule/app-nav-chrome-react`'s `AppShellFooter` — bottom page footer
  with logo / copyright / links / right slot. Same props, same DOM for the
  same input; node props are snippets (or plain strings).
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { AppShellFooterProps } from './types.js'

  let { children, logo, copyright, links, right, className }: AppShellFooterProps = $props()

  const { t } = useTranslation()

  const cm = $derived(getClassMap())
  /** The links nav region's accessible name (locale-reactive). */
  const navLabel = $derived(t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' }))

  let composedSnippetPresent = $state<boolean>()
  let logoPresent = $state<boolean>()
  let copyrightPresent = $state<boolean>()
  const hasField = (value: AppShellFooterProps['logo'], present?: boolean): boolean =>
    typeof value === 'function' ? present !== false : value != null && value !== ''
  const hasChildren = $derived(hasField(children, composedSnippetPresent))
  const showLegacyBrand = $derived(
    !hasChildren || hasField(logo, logoPresent) || hasField(copyright, copyrightPresent),
  )
</script>

<footer
  class={cm.cn(
    cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
    cm.sp('px', 4),
    cm.sp('py', 4),
    className,
  )}
>
  {#if !hasChildren || logo != null || copyright != null}
    <PresentWhileContent present={showLegacyBrand} class={cm.flex({ align: 'center', gap: 'sm' })}>
      {#if typeof logo === 'function'}<ContentOrElse bind:present={logoPresent}
          >{@render logo?.()}</ContentOrElse
        >{:else if logo != null}{logo}{/if}
      {#if copyright}
        {#if typeof copyright === 'function'}
          <PresentWhileContent tag="span" class={cm.textSize('xs')} present={copyrightPresent}
            ><ContentOrElse bind:present={copyrightPresent}>{@render copyright?.()}</ContentOrElse
            ></PresentWhileContent
          >
        {:else}
          <span class={cm.textSize('xs')}>{copyright}</span>
        {/if}
      {/if}
    </PresentWhileContent>
  {/if}
  {#if links && links.length > 0}
    <nav aria-label={navLabel} class={cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' })}>
      {#each links as l, i (i)}
        <a href={l.to ?? '#'} class={cm.cn(cm.textSize('sm'), cm.link)}>
          {#if typeof l.label === 'function'}{@render l.label?.()}{:else}{l.label}{/if}
        </a>
      {/each}
    </nav>
  {/if}
  {#if typeof right === 'function'}{@render right?.()}{:else if right != null}{right}{/if}
  {#if typeof children === 'function'}<ContentOrElse bind:present={composedSnippetPresent}
      >{@render children?.()}</ContentOrElse
    >{:else if children !== undefined && children !== null}{children}{/if}
</footer>

<!--
  IntegrationCard: the Svelte counterpart of
  `@molecule/app-integration-card-react`'s `IntegrationCard` — icon + title +
  description + status label + action button (or link). Same props, same DOM
  for the same input; node-valued props are snippets (or plain strings) and
  every visible status label goes through `t()` so a locale switch re-renders
  it.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Button, Card } from '@molecule/app-ui-svelte'

  import type { IntegrationCardProps, IntegrationStatus } from './types.js'

  let {
    icon,
    title,
    description,
    status,
    action,
    variant = 'card',
    className,
    dataMolId,
    children,
  }: IntegrationCardProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  /**
   * The status label for one connection state, through `t()` under React's
   * `integrationCard.status.*` keys.
   *
   * @param value - The connection status.
   * @returns The translated label.
   */
  function statusText(value: IntegrationStatus): string {
    return value === 'connected'
      ? t('integrationCard.status.connected', {}, { defaultValue: 'Connected' })
      : value === 'pending'
        ? t('integrationCard.status.pending', {}, { defaultValue: 'Connecting…' })
        : value === 'error'
          ? t('integrationCard.status.error', {}, { defaultValue: 'Error' })
          : t('integrationCard.status.disconnected', {}, { defaultValue: 'Not connected' })
  }

  // Every `t(…)` runs inside a `$derived`: it reads the i18n version under the
  // hood, so this re-runs on a locale switch the way React's render-time `t`
  // calls re-run on a re-render.
  const statusLabel = $derived(statusText(status ?? 'disconnected'))
  let snippetPresent = $state<boolean>()
  let titlePresent = $state<boolean>()
  let iconPresent = $state<boolean>()
  let descriptionPresent = $state<boolean>()
  const hasChildren = $derived(
    typeof children === 'function' ? snippetPresent !== false : children != null && children !== '',
  )
  const hasLegacyInput = $derived(Boolean(title || icon || description || action || status))
  const hasLegacyContent = $derived(
    (typeof title === 'function' ? titlePresent : title) ||
      (typeof icon === 'function' ? iconPresent : icon) ||
      (typeof description === 'function' ? descriptionPresent : description) ||
      action ||
      status,
  )
</script>

<Card
  className={cm.cn(className)}
  data-mol-id={dataMolId}
  style={variant === 'cta'
    ? {
        backgroundImage:
          'linear-gradient(135deg, var(--color-primary, #4070e0), var(--color-primary-container, #6b8fe8))',
      }
    : undefined}
>
  {#if !hasChildren || hasLegacyInput}
    <PresentWhileContent
      present={!hasChildren || Boolean(hasLegacyContent)}
      class={cm.flex({ align: 'start', gap: 'md' })}
    >
      {#if icon}
        <PresentWhileContent class={cm.shrink0}>
          {#if hasChildren && typeof icon === 'function'}
            <ContentOrElse bind:present={iconPresent}>{@render icon?.()}</ContentOrElse>
          {:else if typeof icon === 'function'}{@render icon?.()}{:else}{icon}{/if}
        </PresentWhileContent>
      {/if}
      <div class={cm.cn(cm.flex1, cm.stack(2))}>
        {#if !hasChildren || title}
          <PresentWhileContent
            tag="h3"
            present={!hasChildren || typeof title !== 'function' || Boolean(titlePresent)}
            class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
          >
            {#if hasChildren && typeof title === 'function'}
              <ContentOrElse bind:present={titlePresent}>{@render title?.()}</ContentOrElse>
            {:else if typeof title === 'function'}{@render title?.()}{:else}{title}{/if}
          </PresentWhileContent>
        {/if}
        {#if description}
          <PresentWhileContent tag="p" class={cm.textSize('sm')}>
            {#if hasChildren && typeof description === 'function'}
              <ContentOrElse bind:present={descriptionPresent}
                >{@render description?.()}</ContentOrElse
              >
            {:else if typeof description === 'function'}{@render description?.()}{:else}{description}{/if}
          </PresentWhileContent>
        {/if}
        <div class={cm.flex({ align: 'center', justify: 'between', gap: 'sm' })}>
          <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>{statusLabel}</span>
          {#if action}
            {#if action.href}
              <a href={action.href}>
                <Button disabled={Boolean(action.disabled)}>
                  {#if typeof action.label === 'function'}{@render action.label?.()}{:else}{action.label}{/if}
                </Button>
              </a>
            {:else}
              <Button
                disabled={Boolean(action.disabled) || Boolean(action.loading)}
                onClick={(event: MouseEvent) => action?.onClick?.(event)}
              >
                {#if action.loading}…{:else if typeof action.label === 'function'}{@render action.label?.()}{:else}{action.label}{/if}
              </Button>
            {/if}
          {/if}
        </div>
      </div>
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}
    <ContentOrElse bind:present={snippetPresent}>{@render children?.()}</ContentOrElse>
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</Card>

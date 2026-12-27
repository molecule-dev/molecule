<!--
  LoadErrorBanner: the shared "load failed" banner with an owned
  pending-state Retry button. A rejected retry keeps the banner (the caller
  owns the error); without onRetry no retry button renders.
-->
<script lang="ts">
  import { PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { contentPresence, renderedContentCount } from '../content-presence.js'
  import { spreadEvents } from '../dom.js'
  import { reactStyle } from '../style.js'
  import type { LoadErrorBannerProps } from '../types.js'
  import Button from './Button.svelte'
  import Icon from './Icon.svelte'
  import ReactNode from './ReactNode.svelte'

  let {
    message,
    detail,
    onRetry,
    retryLabel,
    retryMolId = 'load-error-retry',
    children,
    className,
    style,
    testId,
    ...rest
  }: LoadErrorBannerProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  let pending = $state(false)
  let retryButtonEl = $state<HTMLButtonElement | null>(null)
  // A retry label that renders nothing (React's `retryLabel ?? default`)
  // falls back to "Retry", so the custom content is measured with the default
  // label counted as the component's own fallback.
  let customRetryLabel = $state(false)
  const reportRetryLabel = (renders: boolean): void => {
    customRetryLabel = renders
  }
  const retryLabelPresence = contentPresence(reportRetryLabel, {
    renders: (element) => renderedContentCount(element) > (customRetryLabel ? 0 : 1),
  })

  $effect(() => {
    if (!retryButtonEl) {
      customRetryLabel = false
      return
    }
    return retryLabelPresence(retryButtonEl)
  })

  const handleRetry = (): void => {
    if (!onRetry || pending) return
    pending = true
    // A rejected or synchronously throwing retry means "still failing": the
    // caller owns that error and keeps showing the banner.
    let result: unknown
    try {
      result = onRetry()
    } catch (_error) {
      // Synchronous failure keeps the banner mounted; clear pending so the user can retry.
      pending = false
      return
    }
    void Promise.resolve(result)
      .catch((_error: unknown) => undefined)
      .finally(() => (pending = false))
  }
</script>

<div
  role="status"
  class={cm.cn(
    cm.flex({ align: 'center', justify: 'between', gap: 'sm', wrap: 'wrap' }),
    cm.sp('px', 3),
    cm.sp('py', 2),
    cm.cornerRadius('lg'),
    cm.borderWidth(1),
    cm.borderColor('error', undefined, 25),
    cm.bgColor('error', 8),
    cm.textError,
    className,
  )}
  data-testid={testId}
  use:reactStyle={style}
  {...reactAttrs(withoutEvents(rest))}
  use:spreadEvents={rest}
>
  <div class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.flex1, cm.minW(0))}>
    <Icon name="x-circle" size={15} aria-hidden className={cm.shrink0} />
    <div class={cm.minW(0)}>
      <p class={cm.cn(cm.textSize('xs'), cm.fontWeight('medium'))}><ReactNode node={message} /></p>
      {#if detail}<PresentWhileContent tag="p" class={cm.cn(cm.textSize('xs'), cm.textMuted)}
          ><ReactNode node={detail} /></PresentWhileContent
        >{/if}
      {@render children?.()}
    </div>
  </div>
  {#if onRetry}
    <Button
      bind:ref={retryButtonEl}
      variant="ghost"
      color="error"
      size="sm"
      className={cm.cn(cm.shrink0, cm.h(7), cm.sp('px', 2), cm.textSize('xs'))}
      onClick={handleRetry}
      disabled={pending}
      data-mol-id={retryMolId}
    >
      {#if pending}{t('loadError.retrying', {}, { defaultValue: 'Retrying…' })}{:else}
        {#if retryLabel}<ReactNode node={retryLabel} />{/if}
        {#if !customRetryLabel}{t('loadError.retry', {}, { defaultValue: 'Retry' })}{/if}
      {/if}
    </Button>
  {/if}
</div>

<!--
  The stateful view for one conversation: the hover preview and the details
  modal of `ContextUsageIndicator`, plus the session-usage fetch through
  `useContextSessionUsage`. Re-created whole by the keyed wrapper beside this
  file, the way React's `key` remounts its view, so this file owns one
  conversation's transient state and nothing survives a key change.

  Styling uses `getClassMap()` (`cm.*`); inline styles appear exactly where
  React uses them, written as CSS strings for the plain elements and as
  React-shaped camelCase objects for the kit's components. All user-facing text
  goes through `t()`.
-->

<script lang="ts">
  import { writable } from 'svelte/store'

  import { formatTokenCount } from '@molecule/app-ai-models'
  import {
    buildContextHistoryChart,
    contextCategoryColor,
    contextCategoryLabel,
    mergeContextHistory,
    sortedCompositionCategories,
  } from '@molecule/app-ide-panel-logic/panels'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Modal, Progress, Tooltip } from '@molecule/app-ui-svelte'

  import { useContextSessionUsage } from '../hooks/useContextSessionUsage.js'
  import ContextSessionUsage from './ContextSessionUsage.svelte'
  import type { ContextUsageIndicatorProps } from './ContextUsageIndicator.svelte'

  let {
    usage,
    history = [],
    compactions = [],
    projectId = undefined,
    conversationId = undefined,
    onOpenSettings = undefined,
  }: ContextUsageIndicatorProps = $props()

  const cm = $derived(getClassMap())
  const { t, locale } = useTranslation()

  let preview = $state(false)
  let open = $state(false)

  // svelte-ignore state_referenced_locally
  const project = writable<string | undefined>(projectId)
  // svelte-ignore state_referenced_locally
  const conversation = writable<string | null | undefined>(conversationId)
  const active = writable(false)
  $effect(() => {
    project.set(projectId)
  })
  $effect(() => {
    conversation.set(conversationId)
  })
  $effect(() => {
    active.set(open || preview)
  })

  $effect(() => {
    if (!preview) return
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') preview = false
    }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  })

  const { data, loading, failed, refresh } = useContextSessionUsage(project, conversation, active)

  const target = $derived(usage.backgroundCompactAtTokens ?? usage.compactAtTokens)
  const limit = $derived(Math.max(1, target ?? usage.contextWindow))
  const ratio = $derived(Math.max(0, usage.inputTokens / limit))
  const percent = $derived(Math.round(ratio * 100))
  const color = $derived(ratio < 0.5 ? cm.textSuccess : ratio < 0.9 ? cm.textWarning : cm.textError)
  const tone = $derived(ratio < 0.5 ? 'success' : ratio < 0.9 ? 'warning' : 'error')
  const dashoffset = $derived(`${16 * Math.PI * (1 - Math.min(ratio, 1))}`)

  const title = $derived.by((): string => {
    void $locale
    return t('ide.chat.context.title', undefined, { defaultValue: 'Context usage' })
  })

  const targetLabel = $derived.by((): string => {
    void $locale
    return target
      ? t('ide.chat.context.target', undefined, { defaultValue: 'Compaction target' })
      : t('ide.chat.context.window', undefined, { defaultValue: 'Context window' })
  })

  const tokenUnit = $derived.by((): string => {
    void $locale
    return t('ide.chat.context.tokenUnit', undefined, { defaultValue: 'tokens' })
  })

  const status = $derived.by((): string => {
    void $locale
    return target != null && ratio >= 1
      ? t('ide.chat.context.atTarget', undefined, { defaultValue: 'At compaction target' })
      : ratio >= 0.9
        ? t('ide.chat.context.nearTarget', undefined, { defaultValue: 'Context nearly full' })
        : t('ide.chat.context.healthy', undefined, { defaultValue: 'Context has room' })
  })

  const ariaLabel = $derived.by((): string => {
    void $locale
    const label = t(
      'ide.chat.context.indicator',
      {
        tokens: formatTokenCount(usage.inputTokens),
        limit: formatTokenCount(limit),
        target: targetLabel,
        percent,
      },
      { defaultValue: '{{tokens}} / {{limit}} tokens · {{target}} ({{percent}}%)' },
    )
    return `${title}: ${label}`
  })

  const triggerStyle = $derived(`display: inline-flex; gap: ${preview ? '4px' : '0px'}`)
  const pctStyle = $derived(
    `width: ${preview ? 'auto' : '0px'}; opacity: ${preview ? '1' : '0'}; overflow: hidden; white-space: nowrap; font-variant-numeric: tabular-nums; font-size: 11px; font-weight: 500; transition: opacity 150ms`,
  )

  const samples = $derived(mergeContextHistory(history, [usage]))
  const chart = $derived(buildContextHistoryChart(samples, limit))
  const categories = $derived(sortedCompositionCategories(usage.composition))
  const barCategories = $derived(categories.filter((category) => (category.percent ?? 0) > 0))

  /**
   * Whether a bubbling over/out crossing counts as an enter/leave boundary.
   *
   * @param element - The element the handlers sit on.
   * @param event - The bubbling mouse event.
   * @returns True when the pointer crossed outside `element`.
   */
  function crossedBoundary(element: HTMLElement, event: MouseEvent): boolean {
    return !element.contains(event.relatedTarget as Node)
  }

  const onWrapperOver = (event: MouseEvent): void => {
    if (crossedBoundary(event.currentTarget as HTMLElement, event)) preview = true
  }
  const onWrapperOut = (event: MouseEvent): void => {
    if (crossedBoundary(event.currentTarget as HTMLElement, event)) preview = false
  }
  const onWrapperFocusIn = (event: FocusEvent): void => {
    const el = event.target as HTMLElement
    try {
      preview = typeof el.matches === 'function' && el.matches(':focus-visible')
    } catch (_error) {
      // :focus-visible unsupported here — don't show on focus; hover still applies.
    }
  }
  const onContentOver = (event: MouseEvent): void => {
    if (crossedBoundary(event.currentTarget as HTMLElement, event)) preview = true
  }
  const onContentOut = (event: MouseEvent): void => {
    if (crossedBoundary(event.currentTarget as HTMLElement, event)) preview = false
  }

  const closeModal = (): void => {
    open = false
  }

  const openModal = (): void => {
    preview = false
    open = true
  }

  const onTriggerKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') preview = false
  }
</script>

{#snippet contextSummary(showWindowSize: boolean)}
  <div style="display: flex; flex-direction: column; gap: 6px">
    <div class={cm.flex({ justify: 'between', align: 'baseline', gap: 'md' })}>
      <strong class={cm.textSize('xs')} style="font-weight: 600">{status}</strong>
      <strong
        class={cm.cn(color, cm.textSize('sm'))}
        style="font-variant-numeric: tabular-nums; font-weight: 600"
      >
        {percent}%
      </strong>
    </div>
    <div
      class={cm.cn(cm.textMuted, cm.textSize('xs'))}
      style="display: flex; justify-content: space-between; align-items: baseline; gap: 8px"
    >
      <span>{targetLabel}</span>
      <span style="font-variant-numeric: tabular-nums">
        {formatTokenCount(usage.inputTokens)} / {formatTokenCount(limit)}
        {tokenUnit}
      </span>
    </div>
    <Progress value={percent} color={tone} size="sm" />
    <div
      class={cm.cn(cm.textMuted, cm.textSize('xs'))}
      style="display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; opacity: 0.85"
    >
      <span>
        {t(
          'ide.chat.context.headroom',
          { tokens: formatTokenCount(Math.max(0, limit - usage.inputTokens)) },
          { defaultValue: '{{tokens}} tokens of headroom' },
        )}
      </span>
      {#if showWindowSize}
        <span style="font-variant-numeric: tabular-nums">
          {t(
            'ide.chat.context.windowSize',
            { tokens: formatTokenCount(usage.contextWindow) },
            { defaultValue: 'Model context window: {{tokens}} tokens.' },
          )}
        </span>
      {/if}
    </div>
  </div>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  style="margin-left: auto"
  onmouseover={onWrapperOver}
  onmouseout={onWrapperOut}
  onfocusin={onWrapperFocusIn}
  onfocusout={() => (preview = false)}
>
  <Tooltip
    placement="top-end"
    automationId="chat-context-tooltip"
    style={{
      display: open ? 'none' : undefined,
      width: 312,
      maxWidth: 'calc(100vw - 32px)',
      whiteSpace: 'normal',
      padding: 0,
      borderRadius: 3,
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.28)',
    }}
  >
    <button
      type="button"
      class={cm.cn(cm.button({ variant: 'ghost', size: 'xs' }), cm.touchTarget)}
      style={triggerStyle}
      data-mol-id="chat-context-usage"
      aria-label={ariaLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      onclick={openModal}
      onkeydown={onTriggerKeyDown}
    >
      <span class={color} aria-hidden="true" data-ctx-pct style={pctStyle}>{percent}%</span>
      <svg class={color} width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle
          cx="9"
          cy="9"
          r="8"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          opacity=".15"
        />
        <circle
          cx="9"
          cy="9"
          r="8"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-dasharray={`${16 * Math.PI}`}
          stroke-dashoffset={dashoffset}
          transform="rotate(-90 9 9)"
          stroke-linecap="round"
        />
      </svg>
    </button>
    {#snippet content()}
      <!-- svelte-ignore a11y_mouse_events_have_key_events -->
      <div
        role="button"
        tabindex={0}
        data-mol-id="chat-context-tooltip-card"
        style="display: flex; flex-direction: column; cursor: pointer"
        onmouseover={onContentOver}
        onmouseout={onContentOut}
        onclick={openModal}
        onkeydown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openModal()
          }
        }}
      >
        <div style="padding: 12px 14px 10px">
          {@render contextSummary(false)}
        </div>
        <div style="padding: 10px 14px; border-top: 1px solid rgba(128, 128, 128, 0.16)">
          <ContextSessionUsage data={$data} loading={$loading} failed={$failed} />
        </div>
        <div
          style="padding: 8px 14px; border-top: 1px solid rgba(128, 128, 128, 0.14); background: rgba(128, 128, 128, 0.05); display: flex; align-items: center; justify-content: space-between; gap: 8px"
        >
          <span class={cm.cn(cm.textMuted, cm.textSize('xs'))}>
            {t('ide.chat.context.openDetails', undefined, {
              defaultValue: 'Click for breakdown, history and settings',
            })}
          </span>
          <svg
            aria-hidden="true"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            style="flex-shrink: 0; opacity: 0.6"
          >
            <path
              d="M4.5 3l3 3-3 3"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </div>
      </div>
    {/snippet}
  </Tooltip>
</div>

<Modal {open} onClose={closeModal} {title} size="lg" automationId="chat-context-modal">
  <div style="display: flex; flex-direction: column; gap: 14px">
    <section
      data-mol-id="chat-context-overview"
      style="border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; overflow: hidden"
    >
      <div style="padding: 14px 16px">
        {@render contextSummary(true)}
        {#if target != null}
          <p
            class={cm.cn(cm.textMuted, cm.textSize('xs'))}
            style="margin: 8px 0px 0px; opacity: 0.85; line-height: 1.45"
          >
            {t('ide.chat.context.targetHelp', undefined, {
              defaultValue:
                'Compaction is scheduled around this target; progress can continue while the summary is prepared.',
            })}
          </p>
        {/if}
      </div>
      <div style="padding: 12px 16px; border-top: 1px solid rgba(128, 128, 128, 0.14)">
        <ContextSessionUsage data={$data} loading={$loading} failed={$failed} layout="grid" />
      </div>
      {#if projectId || onOpenSettings}
        <div
          style="padding: 8px 16px; border-top: 1px solid rgba(128, 128, 128, 0.14); background: rgba(128, 128, 128, 0.04); display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap"
        >
          {#if projectId}
            <button
              type="button"
              data-mol-id="chat-context-refresh"
              class={cm.cn(
                cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
                cm.touchTargetCompact,
              )}
              disabled={$loading}
              onclick={() => refresh()}
            >
              {t('ide.chat.context.refresh', undefined, { defaultValue: 'Refresh usage' })}
            </button>
          {/if}
          {#if onOpenSettings}
            <button
              type="button"
              data-mol-id="chat-context-settings"
              class={cm.cn(
                cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
                cm.touchTargetCompact,
              )}
              onclick={() => {
                open = false
                onOpenSettings()
              }}
            >
              {t('ide.chat.context.settings', undefined, { defaultValue: 'Chat settings' })}
            </button>
          {/if}
        </div>
      {/if}
    </section>
    {#if usage.composition}
      <section
        data-mol-id="chat-context-composition"
        style="border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px"
      >
        <div
          style="display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap"
        >
          <h3 class={cm.cn(cm.fontWeight('semibold'), cm.textSize('xs'))} style="margin: 0px">
            {t('ide.chat.context.breakdown', undefined, { defaultValue: 'Request composition' })}
          </h3>
          <p
            class={cm.cn(cm.textMuted, cm.textSize('xs'))}
            style="margin: 0px; font-variant-numeric: tabular-nums"
          >
            {#if usage.composition.actualInputTokens != null}
              {t(
                'ide.chat.context.actual',
                { tokens: usage.composition.actualInputTokens.toLocaleString() },
                {
                  defaultValue:
                    'Provider-reported input: {{tokens}} tokens (including cached input).',
                },
              )}
            {:else}
              {t('ide.chat.context.pending', undefined, {
                defaultValue: 'Provider usage is pending; current token counts are estimates.',
              })}
            {/if}
          </p>
        </div>
        {#if barCategories.length > 0}
          <div
            data-mol-id="chat-context-composition-bar"
            aria-hidden="true"
            style="display: flex; gap: 2px; height: 8px; border-radius: 9999px; overflow: hidden; background: rgba(128, 128, 128, 0.12)"
          >
            {#each barCategories as category (category.id)}
              <span
                style={`flex-grow: ${category.percent ?? 0}; flex-basis: 0px; min-width: 3px; background: ${contextCategoryColor(category.id)}`}
              ></span>
            {/each}
          </div>
        {/if}
        <div style="overflow-x: auto">
          <table
            class={cm.table}
            style="text-align: left; border-collapse: collapse; font-size: 12px"
          >
            <caption class={cm.srOnly}>
              {t('ide.chat.context.breakdown', undefined, { defaultValue: 'Request composition' })}
            </caption>
            <thead class={cm.tableHeader}>
              <tr style="border-color: rgba(128, 128, 128, 0.16)">
                <th class={cm.tableHead} style="height: auto; padding: 6px 8px; font-size: 11px">
                  {t('ide.chat.context.category', undefined, { defaultValue: 'Category' })}
                </th>
                <th
                  class={cm.tableHead}
                  style="height: auto; padding: 6px 8px; font-size: 11px; text-align: right"
                >
                  {t('ide.chat.context.tokens', undefined, { defaultValue: 'Est. tokens' })}
                </th>
                <th
                  class={cm.tableHead}
                  style="height: auto; padding: 6px 8px; font-size: 11px; text-align: right"
                >
                  {t('ide.chat.context.share', undefined, { defaultValue: 'Share' })}
                </th>
                <th
                  class={cm.tableHead}
                  style="height: auto; padding: 6px 8px; font-size: 11px; text-align: right"
                >
                  {t('ide.chat.context.bytes', undefined, { defaultValue: 'Bytes' })}
                </th>
              </tr>
            </thead>
            <tbody class={cm.tableBody}>
              {#each categories as category (category.id)}
                <tr class={cm.tableRow} style="border-color: rgba(128, 128, 128, 0.16)">
                  <th scope="row" class={cm.tableCell} style="padding: 6px 8px; font-weight: 500">
                    <span style="display: inline-flex; align-items: center; gap: 8px">
                      <span
                        aria-hidden="true"
                        style={`width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: ${contextCategoryColor(category.id)}`}
                      ></span>
                      {contextCategoryLabel(t, category.id)}
                    </span>
                  </th>
                  <td
                    class={cm.tableCell}
                    style="padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap"
                  >
                    {`${category.estimatedTokens?.toLocaleString() ?? '—'}${category.unknownItems > 0 ? ' + ?' : ''}`}
                  </td>
                  <td
                    class={cm.tableCell}
                    style="padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap"
                  >
                    <span
                      style="display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px"
                    >
                      {#if category.percent != null}
                        <span
                          aria-hidden="true"
                          style="width: 36px; height: 4px; border-radius: 9999px; overflow: hidden; background: rgba(128, 128, 128, 0.16); display: inline-block"
                        >
                          <span
                            style={`display: block; width: ${Math.min(100, Math.max(0, category.percent))}%; height: 100%; border-radius: 9999px; background: ${contextCategoryColor(category.id)}`}
                          ></span>
                        </span>
                      {/if}
                      <span>{category.percent == null ? '—' : `${category.percent}%`}</span>
                    </span>
                  </td>
                  <td
                    class={cm.cn(cm.tableCell, cm.textMuted)}
                    style="padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap"
                  >
                    {category.bytes.toLocaleString()}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        <p
          class={cm.cn(cm.textMuted, cm.textSize('xs'))}
          style="margin: 0px; opacity: 0.85; line-height: 1.45"
        >
          {t(
            'ide.chat.context.estimate',
            {
              tokens: usage.composition.estimatedTokens.toLocaleString(),
              bytes: usage.composition.totalBytes.toLocaleString(),
              chars: usage.composition.totalChars.toLocaleString(),
            },
            {
              defaultValue:
                'Known text estimate: {{tokens}} tokens. Request: {{chars}} characters / {{bytes}} bytes. Shares describe estimated tokens, not billed allocation.',
            },
          )}
        </p>
        {#if usage.composition.unknownTokenItems > 0 || usage.composition.serializationFailures > 0}
          <p
            class={cm.cn(cm.textMuted, cm.textSize('xs'))}
            style="margin: 0px; padding: 6px 10px; border-radius: 3px; border: 1px solid rgba(227, 179, 65, 0.32); background: rgba(227, 179, 65, 0.08); line-height: 1.45"
          >
            {t('ide.chat.context.unknown', undefined, {
              defaultValue:
                'Some image, attachment, or unmeasurable content has an unknown token cost and is excluded from estimated shares.',
            })}
          </p>
        {/if}
      </section>
    {/if}
    {#if chart}
      <figure
        data-mol-id="chat-context-history"
        style="margin: 0px; border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px"
      >
        <figcaption
          style="display: flex; align-items: baseline; justify-content: space-between; gap: 12px"
        >
          <span class={cm.cn(cm.fontWeight('semibold'), cm.textSize('xs'))}>
            {t(
              'ide.chat.context.history',
              { count: chart.count },
              { defaultValue: 'Context over time · {{count}} requests' },
            )}
          </span>
          <span
            class={cm.cn(cm.textMuted, cm.textSize('xs'))}
            style="font-variant-numeric: tabular-nums"
          >
            {formatTokenCount(chart.maxTokens)}
            {tokenUnit}
          </span>
        </figcaption>
        <svg
          class={color}
          viewBox="0 0 320 96"
          role="img"
          aria-label={t('ide.chat.context.chart', undefined, {
            defaultValue: 'Input tokens over time; dashed line marks the current target',
          })}
          style="width: 100%; height: 112px; display: block"
        >
          <line
            x1="8"
            x2="312"
            y1="8"
            y2="8"
            stroke="currentColor"
            opacity=".12"
            stroke-width="1"
          />
          <line
            x1="8"
            x2="312"
            y1="48"
            y2="48"
            stroke="currentColor"
            opacity=".12"
            stroke-width="1"
          />
          <line
            x1="8"
            x2="312"
            y1="88"
            y2="88"
            stroke="currentColor"
            opacity=".16"
            stroke-width="1"
          />
          <line
            x1="8"
            x2="312"
            y1={chart.targetY}
            y2={chart.targetY}
            stroke="currentColor"
            opacity=".45"
            stroke-width="1"
            stroke-dasharray="4 3"
          />
          <polygon points={chart.areaPoints} fill="currentColor" opacity=".12" />
          <polyline
            points={chart.points}
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <circle cx={chart.lastX} cy={chart.lastY} r="3" fill="currentColor" />
        </svg>
        <div
          class={cm.cn(cm.textMuted, cm.textSize('xs'))}
          style="display: flex; justify-content: space-between; font-variant-numeric: tabular-nums"
        >
          <span>{chart.start ? new Date(chart.start).toLocaleTimeString() : ''}</span>
          <span>{chart.end ? new Date(chart.end).toLocaleTimeString() : ''}</span>
        </div>
      </figure>
    {/if}
    {#if compactions.length > 0}
      <details
        data-mol-id="chat-context-compactions"
        style="border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; overflow: hidden"
      >
        <summary
          class={cm.cn(cm.fontWeight('medium'), cm.textSize('xs'))}
          style="padding: 9px 14px; cursor: pointer; user-select: none"
        >
          {t(
            'ide.chat.context.compactions',
            { count: compactions.length },
            { defaultValue: 'Completed compactions: {{count}}' },
          )}
        </summary>
        <ul
          style="list-style: none; margin: 0px; padding: 6px 14px 10px; border-top: 1px solid rgba(128, 128, 128, 0.14); display: flex; flex-direction: column; gap: 4px"
        >
          {#each compactions as event, index (`${event.at}-${index}`)}
            <li
              class={cm.cn(cm.textMuted, cm.textSize('xs'))}
              style="font-variant-numeric: tabular-nums"
            >
              {t(
                'ide.chat.context.compaction',
                {
                  at: new Date(event.at).toLocaleTimeString(),
                  before: event.beforeChars.toLocaleString(),
                  after: event.afterChars.toLocaleString(),
                  seconds: Math.round(event.elapsedMs / 1000),
                },
                { defaultValue: '{{at}} · {{before}} → {{after}} characters · {{seconds}}s' },
              )}
            </li>
          {/each}
        </ul>
      </details>
    {/if}
  </div>
</Modal>

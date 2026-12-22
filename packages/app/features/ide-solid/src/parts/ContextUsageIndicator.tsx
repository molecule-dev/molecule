/**
 * A colored context ring with progressive context, session and allowance
 * details — the Solid counterpart of `@molecule/app-ide-react`'s
 * `ContextUsageIndicator` (see that file for the design notes): the same props
 * (React names), the same DOM for the same input, the same callbacks and
 * service calls.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'

import type { ContextCompaction, ContextUsage } from '@molecule/app-ai-chat'
import { formatTokenCount } from '@molecule/app-ai-models'
import {
  buildContextHistoryChart,
  contextCategoryColor,
  contextCategoryLabel,
  mergeContextHistory,
  sortedCompositionCategories,
} from '@molecule/app-ide-panel-logic/panels'
import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Modal, Progress, Tooltip } from '@molecule/app-ui-solid'

import { ContextSessionUsage, useContextSessionUsage } from './ContextSessionUsage.jsx'

/** Props for {@link ContextUsageIndicator} — the React prop names, React's own contract. */
export interface ContextUsageIndicatorProps {
  /** The conversation's current usage sample. */
  usage: ContextUsage
  /** The earlier samples of the conversation, for the history chart. */
  history?: ContextUsage[]
  /** The completed compactions of the conversation. */
  compactions?: ContextCompaction[]
  /** The project whose session totals load; absent renders no refresh button. */
  projectId?: string
  /** The conversation the usage belongs to (`null` scopes the session to the project). */
  conversationId?: string | null
  /** Opens the chat settings; absent renders no settings button. */
  onOpenSettings?: () => void
}

/** React's `key` for the view, from the project and conversation ids. */
const sessionKey = (props: ContextUsageIndicatorProps): string =>
  `${props.projectId ?? ''}:${props.conversationId ?? ''}`

/** The percentage span's inline style, from React's reveal widths. */
function pctStyle(preview: boolean): Record<string, string> {
  return {
    width: preview ? 'auto' : '0px',
    opacity: preview ? '1' : '0',
    overflow: 'hidden',
    'white-space': 'nowrap',
    'font-variant-numeric': 'tabular-nums',
    'font-size': '11px',
    'font-weight': '500',
    transition: 'opacity 150ms',
  }
}

/** The trigger button's inline style. */
function triggerStyle(preview: boolean): Record<string, string> {
  return { display: 'inline-flex', gap: preview ? '4px' : '0px' }
}

/** Whether a bubbling over/out event crossed the element's boundary. */
function crossedBoundary(element: HTMLElement, event: MouseEvent): boolean {
  return !element.contains(event.relatedTarget as Node)
}

/** The tooltip box's inline style, hiding while the details modal is open. */
function tooltipStyle(open: boolean): Record<string, string> {
  return {
    ...(open ? { display: 'none' } : {}),
    width: '312px',
    'max-width': 'calc(100vw - 32px)',
    'white-space': 'normal',
    padding: '0px',
    'border-radius': '3px',
    'box-shadow': '0 12px 32px rgba(0, 0, 0, 0.28)',
  }
}

/**
 * The stateful view for one conversation: owns the hover preview and the
 * details modal, and loads the session totals while either is showing.
 */
function ContextUsageView(props: ContextUsageIndicatorProps): JSX.Element {
  const cm = getClassMap()
  const { t, locale } = useTranslation()
  const [preview, setPreview] = createSignal(false)
  const [open, setOpen] = createSignal(false)

  createEffect(() => {
    const visible = preview()
    if (typeof document === 'undefined') return
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPreview(false)
    }
    if (visible) document.addEventListener('keydown', dismiss)
    onCleanup(() => document.removeEventListener('keydown', dismiss))
  })

  const session = useContextSessionUsage(
    () => props.projectId,
    () => props.conversationId,
    () => open() || preview(),
  )

  const target = (): number | undefined =>
    props.usage.backgroundCompactAtTokens ?? props.usage.compactAtTokens
  const limit = (): number => Math.max(1, target() ?? props.usage.contextWindow)
  const ratio = (): number => Math.max(0, props.usage.inputTokens / limit())
  const percent = (): number => Math.round(ratio() * 100)
  const color = (): string =>
    ratio() < 0.5 ? cm.textSuccess : ratio() < 0.9 ? cm.textWarning : cm.textError
  const tone = (): 'success' | 'warning' | 'error' =>
    ratio() < 0.5 ? 'success' : ratio() < 0.9 ? 'warning' : 'error'
  const dashoffset = (): string => `${16 * Math.PI * (1 - Math.min(ratio(), 1))}`

  const title = (): string => {
    locale()
    return t('ide.chat.context.title', undefined, { defaultValue: 'Context usage' })
  }

  const targetLabel = (): string => {
    locale()
    return target()
      ? t('ide.chat.context.target', undefined, { defaultValue: 'Compaction target' })
      : t('ide.chat.context.window', undefined, { defaultValue: 'Context window' })
  }

  const tokenUnit = (): string => {
    locale()
    return t('ide.chat.context.tokenUnit', undefined, { defaultValue: 'tokens' })
  }

  const status = (): string => {
    locale()
    return target() != null && ratio() >= 1
      ? t('ide.chat.context.atTarget', undefined, { defaultValue: 'At compaction target' })
      : ratio() >= 0.9
        ? t('ide.chat.context.nearTarget', undefined, { defaultValue: 'Context nearly full' })
        : t('ide.chat.context.healthy', undefined, { defaultValue: 'Context has room' })
  }

  const ariaLabel = (): string => {
    locale()
    const label = t(
      'ide.chat.context.indicator',
      {
        tokens: formatTokenCount(props.usage.inputTokens),
        limit: formatTokenCount(limit()),
        target: targetLabel(),
        percent: percent(),
      },
      { defaultValue: '{{tokens}} / {{limit}} tokens · {{target}} ({{percent}}%)' },
    )
    return `${title()}: ${label}`
  }

  const contextSummary = (showWindowSize: boolean): JSX.Element => {
    locale()
    return (
      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
        <div class={cm.flex({ justify: 'between', align: 'baseline', gap: 'md' })}>
          <strong class={cm.textSize('xs')} style={{ 'font-weight': '600' }}>
            {status()}
          </strong>
          <strong
            class={cm.cn(color(), cm.textSize('sm'))}
            style={{ 'font-variant-numeric': 'tabular-nums', 'font-weight': '600' }}
          >
            {percent()}%
          </strong>
        </div>
        <div
          class={cm.cn(cm.textMuted, cm.textSize('xs'))}
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'baseline',
            gap: '8px',
          }}
        >
          <span>{targetLabel()}</span>
          <span style={{ 'font-variant-numeric': 'tabular-nums' }}>
            {`${formatTokenCount(props.usage.inputTokens)} / ${formatTokenCount(limit())} ${tokenUnit()}`}
          </span>
        </div>
        <Progress value={percent()} color={tone()} size="sm" />
        <div
          class={cm.cn(cm.textMuted, cm.textSize('xs'))}
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'baseline',
            gap: '8px',
            'flex-wrap': 'wrap',
            opacity: '0.85',
          }}
        >
          <span>
            {t(
              'ide.chat.context.headroom',
              { tokens: formatTokenCount(Math.max(0, limit() - props.usage.inputTokens)) },
              { defaultValue: '{{tokens}} tokens of headroom' },
            )}
          </span>
          {showWindowSize ? (
            <span style={{ 'font-variant-numeric': 'tabular-nums' }}>
              {t(
                'ide.chat.context.windowSize',
                { tokens: formatTokenCount(props.usage.contextWindow) },
                { defaultValue: 'Model context window: {{tokens}} tokens.' },
              )}
            </span>
          ) : null}
        </div>
      </div>
    )
  }

  const sessionRows = (layout: 'stack' | 'grid' = 'stack'): JSX.Element => (
    <ContextSessionUsage
      data={session.data()}
      loading={session.loading()}
      failed={session.failed()}
      layout={layout}
    />
  )

  const tooltipContent = (): JSX.Element => {
    locale()
    return (
      <div
        role="button"
        tabindex={0}
        data-mol-id="chat-context-tooltip-card"
        style={{ display: 'flex', 'flex-direction': 'column', cursor: 'pointer' }}
        onMouseOver={(event: MouseEvent) => {
          if (crossedBoundary(event.currentTarget as HTMLElement, event)) setPreview(true)
        }}
        onMouseOut={(event: MouseEvent) => {
          if (crossedBoundary(event.currentTarget as HTMLElement, event)) setPreview(false)
        }}
        onClick={() => {
          setPreview(false)
          setOpen(true)
        }}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            setPreview(false)
            setOpen(true)
          }
        }}
      >
        <div style={{ padding: '12px 14px 10px' }}>{contextSummary(false)}</div>
        <div
          style={{
            padding: '10px 14px',
            'border-top': '1px solid rgba(128,128,128,0.16)',
          }}
        >
          {sessionRows('stack')}
        </div>
        <div
          style={{
            padding: '8px 14px',
            'border-top': '1px solid rgba(128,128,128,0.14)',
            background: 'rgba(128,128,128,0.05)',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '8px',
          }}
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
            style={{ 'flex-shrink': '0', opacity: '0.6' }}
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
    )
  }

  const trigger = (): JSX.Element => (
    <Tooltip
      placement="top-end"
      automationId="chat-context-tooltip"
      style={tooltipStyle(open())}
      content={tooltipContent()}
    >
      <button
        type="button"
        class={cm.cn(cm.button({ variant: 'ghost', size: 'xs' }), cm.touchTarget)}
        style={triggerStyle(preview())}
        data-mol-id="chat-context-usage"
        aria-label={ariaLabel()}
        aria-haspopup="dialog"
        aria-expanded={open()}
        onClick={() => {
          setPreview(false)
          setOpen(true)
        }}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key === 'Escape') setPreview(false)
        }}
      >
        <span class={color()} aria-hidden="true" data-ctx-pct="" style={pctStyle(preview())}>
          {percent()}%
        </span>
        <svg class={color()} width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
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
            stroke-dashoffset={dashoffset()}
            transform="rotate(-90 9 9)"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </Tooltip>
  )

  const compositionSection = (): JSX.Element | null => {
    locale()
    const composition = props.usage.composition
    if (!composition) return null
    const rows = sortedCompositionCategories(composition)
    const barRows = rows.filter((category) => (category.percent ?? 0) > 0)
    return (
      <section
        data-mol-id="chat-context-composition"
        style={{
          border: '1px solid rgba(128,128,128,0.2)',
          'border-radius': '3px',
          padding: '12px 14px',
          display: 'flex',
          'flex-direction': 'column',
          gap: '10px',
        }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'baseline',
            'justify-content': 'space-between',
            gap: '12px',
            'flex-wrap': 'wrap',
          }}
        >
          <h3 class={cm.cn(cm.fontWeight('semibold'), cm.textSize('xs'))} style={{ margin: '0px' }}>
            {t('ide.chat.context.breakdown', undefined, { defaultValue: 'Request composition' })}
          </h3>
          <p
            class={cm.cn(cm.textMuted, cm.textSize('xs'))}
            style={{ margin: '0px', 'font-variant-numeric': 'tabular-nums' }}
          >
            {composition.actualInputTokens != null
              ? t(
                  'ide.chat.context.actual',
                  { tokens: composition.actualInputTokens.toLocaleString() },
                  {
                    defaultValue:
                      'Provider-reported input: {{tokens}} tokens (including cached input).',
                  },
                )
              : t('ide.chat.context.pending', undefined, {
                  defaultValue: 'Provider usage is pending; current token counts are estimates.',
                })}
          </p>
        </div>
        {barRows.length > 0 ? (
          <div
            data-mol-id="chat-context-composition-bar"
            aria-hidden="true"
            style={{
              display: 'flex',
              gap: '2px',
              height: '8px',
              'border-radius': '9999px',
              overflow: 'hidden',
              background: 'rgba(128,128,128,0.12)',
            }}
          >
            {barRows.map((category) => (
              <span
                style={{
                  'flex-grow': `${category.percent ?? 0}`,
                  'flex-basis': '0px',
                  'min-width': '3px',
                  background: contextCategoryColor(category.id),
                }}
              />
            ))}
          </div>
        ) : null}
        <div style={{ 'overflow-x': 'auto' }}>
          <table
            class={cm.table}
            style={{ 'text-align': 'left', 'border-collapse': 'collapse', 'font-size': '12px' }}
          >
            <caption class={cm.srOnly}>
              {t('ide.chat.context.breakdown', undefined, { defaultValue: 'Request composition' })}
            </caption>
            <thead class={cm.tableHeader}>
              <tr style={{ 'border-color': 'rgba(128,128,128,0.16)' }}>
                <th
                  class={cm.tableHead}
                  style={{ height: 'auto', padding: '6px 8px', 'font-size': '11px' }}
                >
                  {t('ide.chat.context.category', undefined, { defaultValue: 'Category' })}
                </th>
                <th
                  class={cm.tableHead}
                  style={{
                    height: 'auto',
                    padding: '6px 8px',
                    'font-size': '11px',
                    'text-align': 'right',
                  }}
                >
                  {t('ide.chat.context.tokens', undefined, { defaultValue: 'Est. tokens' })}
                </th>
                <th
                  class={cm.tableHead}
                  style={{
                    height: 'auto',
                    padding: '6px 8px',
                    'font-size': '11px',
                    'text-align': 'right',
                  }}
                >
                  {t('ide.chat.context.share', undefined, { defaultValue: 'Share' })}
                </th>
                <th
                  class={cm.tableHead}
                  style={{
                    height: 'auto',
                    padding: '6px 8px',
                    'font-size': '11px',
                    'text-align': 'right',
                  }}
                >
                  {t('ide.chat.context.bytes', undefined, { defaultValue: 'Bytes' })}
                </th>
              </tr>
            </thead>
            <tbody class={cm.tableBody}>
              {rows.map((category) => (
                <tr class={cm.tableRow} style={{ 'border-color': 'rgba(128,128,128,0.16)' }}>
                  <th
                    scope="row"
                    class={cm.tableCell}
                    style={{ padding: '6px 8px', 'font-weight': '500' }}
                  >
                    <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '8px' }}>
                      <span
                        aria-hidden="true"
                        style={{
                          width: '8px',
                          height: '8px',
                          'border-radius': '50%',
                          'flex-shrink': '0',
                          background: contextCategoryColor(category.id),
                        }}
                      />
                      {contextCategoryLabel(t, category.id)}
                    </span>
                  </th>
                  <td
                    class={cm.tableCell}
                    style={{
                      padding: '6px 8px',
                      'text-align': 'right',
                      'font-variant-numeric': 'tabular-nums',
                      'white-space': 'nowrap',
                    }}
                  >
                    {`${category.estimatedTokens?.toLocaleString() ?? '—'}${
                      category.unknownItems > 0 ? ' + ?' : ''
                    }`}
                  </td>
                  <td
                    class={cm.tableCell}
                    style={{
                      padding: '6px 8px',
                      'text-align': 'right',
                      'font-variant-numeric': 'tabular-nums',
                      'white-space': 'nowrap',
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        'align-items': 'center',
                        'justify-content': 'flex-end',
                        gap: '6px',
                      }}
                    >
                      {category.percent != null ? (
                        <span
                          aria-hidden="true"
                          style={{
                            width: '36px',
                            height: '4px',
                            'border-radius': '9999px',
                            overflow: 'hidden',
                            background: 'rgba(128,128,128,0.16)',
                            display: 'inline-block',
                          }}
                        >
                          <span
                            style={{
                              display: 'block',
                              width: `${Math.min(100, Math.max(0, category.percent))}%`,
                              height: '100%',
                              'border-radius': '9999px',
                              background: contextCategoryColor(category.id),
                            }}
                          />
                        </span>
                      ) : null}
                      <span>{category.percent == null ? '—' : `${category.percent}%`}</span>
                    </span>
                  </td>
                  <td
                    class={cm.cn(cm.tableCell, cm.textMuted)}
                    style={{
                      padding: '6px 8px',
                      'text-align': 'right',
                      'font-variant-numeric': 'tabular-nums',
                      'white-space': 'nowrap',
                    }}
                  >
                    {category.bytes.toLocaleString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p
          class={cm.cn(cm.textMuted, cm.textSize('xs'))}
          style={{ margin: '0px', opacity: '0.85', 'line-height': '1.45' }}
        >
          {t(
            'ide.chat.context.estimate',
            {
              tokens: composition.estimatedTokens.toLocaleString(),
              bytes: composition.totalBytes.toLocaleString(),
              chars: composition.totalChars.toLocaleString(),
            },
            {
              defaultValue:
                'Known text estimate: {{tokens}} tokens. Request: {{chars}} characters / {{bytes}} bytes. Shares describe estimated tokens, not billed allocation.',
            },
          )}
        </p>
        {composition.unknownTokenItems > 0 || composition.serializationFailures > 0 ? (
          <p
            class={cm.cn(cm.textMuted, cm.textSize('xs'))}
            style={{
              margin: '0px',
              padding: '6px 10px',
              'border-radius': '3px',
              border: '1px solid rgba(227,179,65,0.32)',
              background: 'rgba(227,179,65,0.08)',
              'line-height': '1.45',
            }}
          >
            {t('ide.chat.context.unknown', undefined, {
              defaultValue:
                'Some image, attachment, or unmeasurable content has an unknown token cost and is excluded from estimated shares.',
            })}
          </p>
        ) : null}
      </section>
    )
  }

  const historyFigure = (): JSX.Element | null => {
    locale()
    const samples = mergeContextHistory(props.history ?? [], [props.usage])
    const chart = buildContextHistoryChart(samples, limit())
    if (!chart) return null
    return (
      <figure
        data-mol-id="chat-context-history"
        style={{
          margin: '0px',
          border: '1px solid rgba(128,128,128,0.2)',
          'border-radius': '3px',
          padding: '12px 14px',
          display: 'flex',
          'flex-direction': 'column',
          gap: '8px',
        }}
      >
        <figcaption
          style={{
            display: 'flex',
            'align-items': 'baseline',
            'justify-content': 'space-between',
            gap: '12px',
          }}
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
            style={{ 'font-variant-numeric': 'tabular-nums' }}
          >
            {`${formatTokenCount(chart.maxTokens)} ${tokenUnit()}`}
          </span>
        </figcaption>
        <svg
          class={color()}
          viewBox="0 0 320 96"
          role="img"
          aria-label={t('ide.chat.context.chart', undefined, {
            defaultValue: 'Input tokens over time; dashed line marks the current target',
          })}
          style={{ width: '100%', height: '112px', display: 'block' }}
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
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'font-variant-numeric': 'tabular-nums',
          }}
        >
          <span>{chart.start ? new Date(chart.start).toLocaleTimeString() : ''}</span>
          <span>{chart.end ? new Date(chart.end).toLocaleTimeString() : ''}</span>
        </div>
      </figure>
    )
  }

  const compactions = (): JSX.Element | null => {
    locale()
    const events = props.compactions ?? []
    if (events.length === 0) return null
    return (
      <details
        data-mol-id="chat-context-compactions"
        style={{
          border: '1px solid rgba(128,128,128,0.2)',
          'border-radius': '3px',
          overflow: 'hidden',
        }}
      >
        <summary
          class={cm.cn(cm.fontWeight('medium'), cm.textSize('xs'))}
          style={{ padding: '9px 14px', cursor: 'pointer', 'user-select': 'none' }}
        >
          {t(
            'ide.chat.context.compactions',
            { count: events.length },
            { defaultValue: 'Completed compactions: {{count}}' },
          )}
        </summary>
        <ul
          style={{
            'list-style': 'none',
            margin: '0px',
            padding: '6px 14px 10px',
            'border-top': '1px solid rgba(128,128,128,0.14)',
            display: 'flex',
            'flex-direction': 'column',
            gap: '4px',
          }}
        >
          {events.map((event) => (
            <li
              class={cm.cn(cm.textMuted, cm.textSize('xs'))}
              style={{ 'font-variant-numeric': 'tabular-nums' }}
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
          ))}
        </ul>
      </details>
    )
  }

  const targetHelp = (): JSX.Element | null => {
    locale()
    if (target() == null) return null
    return (
      <p
        class={cm.cn(cm.textMuted, cm.textSize('xs'))}
        style={{ margin: '8px 0px 0px', opacity: '0.85', 'line-height': '1.45' }}
      >
        {t('ide.chat.context.targetHelp', undefined, {
          defaultValue:
            'Compaction is scheduled around this target; progress can continue while the summary is prepared.',
        })}
      </p>
    )
  }

  const modalBody = (): JSX.Element => (
    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}>
      <section
        data-mol-id="chat-context-overview"
        style={{
          border: '1px solid rgba(128,128,128,0.2)',
          'border-radius': '3px',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '14px 16px' }}>
          {contextSummary(true)}
          {targetHelp()}
        </div>
        <div
          style={{
            padding: '12px 16px',
            'border-top': '1px solid rgba(128,128,128,0.14)',
          }}
        >
          {sessionRows('grid')}
        </div>
        <Show when={props.projectId || props.onOpenSettings} fallback={null}>
          <div
            style={{
              padding: '8px 16px',
              'border-top': '1px solid rgba(128,128,128,0.14)',
              background: 'rgba(128,128,128,0.04)',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'flex-end',
              gap: '8px',
              'flex-wrap': 'wrap',
            }}
          >
            <Show when={props.projectId} fallback={null}>
              <button
                type="button"
                data-mol-id="chat-context-refresh"
                class={cm.cn(
                  cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
                  cm.touchTargetCompact,
                )}
                disabled={session.loading()}
                onClick={() => session.refresh()}
              >
                {(() => {
                  locale()
                  return t('ide.chat.context.refresh', undefined, {
                    defaultValue: 'Refresh usage',
                  })
                })()}
              </button>
            </Show>
            <Show when={props.onOpenSettings} fallback={null}>
              <button
                type="button"
                data-mol-id="chat-context-settings"
                class={cm.cn(
                  cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
                  cm.touchTargetCompact,
                )}
                onClick={() => {
                  setOpen(false)
                  props.onOpenSettings?.()
                }}
              >
                {(() => {
                  locale()
                  return t('ide.chat.context.settings', undefined, {
                    defaultValue: 'Chat settings',
                  })
                })()}
              </button>
            </Show>
          </div>
        </Show>
      </section>
      {compositionSection()}
      {historyFigure()}
      {compactions()}
    </div>
  )

  return (
    <>
      <div
        style={{ 'margin-left': 'auto' }}
        onMouseOver={(event: MouseEvent) => {
          if (crossedBoundary(event.currentTarget as HTMLElement, event)) setPreview(true)
        }}
        onMouseOut={(event: MouseEvent) => {
          if (crossedBoundary(event.currentTarget as HTMLElement, event)) setPreview(false)
        }}
        onFocusIn={(event: FocusEvent) => {
          const el = event.target as HTMLElement
          try {
            setPreview(typeof el.matches === 'function' && el.matches(':focus-visible'))
          } catch (_error) {
            // :focus-visible unsupported here — don't show on focus; hover still applies.
          }
        }}
        onFocusOut={() => {
          setPreview(false)
        }}
      >
        {trigger()}
      </div>
      <Modal
        open={open()}
        onClose={() => {
          setOpen(false)
        }}
        title={title()}
        size="lg"
        automationId="chat-context-modal"
      >
        {modalBody()}
      </Modal>
    </>
  )
}

/**
 * A colored context ring with progressive context, session and allowance
 * details.
 */
export function ContextUsageIndicator(props: ContextUsageIndicatorProps): JSX.Element {
  return (
    <For each={[sessionKey(props)]}>
      {() => (
        <ContextUsageView
          usage={props.usage}
          history={props.history}
          compactions={props.compactions}
          projectId={props.projectId}
          conversationId={props.conversationId}
          onOpenSettings={props.onOpenSettings}
        />
      )}
    </For>
  )
}

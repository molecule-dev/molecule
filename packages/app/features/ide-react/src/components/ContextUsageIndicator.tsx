import { type JSX, useEffect, useState } from 'react'

import type { ContextCompaction, ContextUsage } from '@molecule/app-ai-chat'
import { formatTokenCount } from '@molecule/app-ai-models'
import {
  buildContextHistoryChart,
  contextCategoryColor,
  contextCategoryLabel,
  mergeContextHistory,
  sortedCompositionCategories,
} from '@molecule/app-ide-panel-logic/panels'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Modal, Progress, Tooltip } from '@molecule/app-ui-react'

import { ContextSessionUsage, useContextSessionUsage } from './ContextSessionUsage.js'

// The category display names live in @molecule/app-ide-panel-logic
// (contextCategoryLabel): one literal `ide.chat.context.category.<id>` t()
// call per ContextCategoryId, so the i18n gate can verify every key and every
// framework's panel shares one table.

interface ContextUsageIndicatorProps {
  usage: ContextUsage
  history?: ContextUsage[]
  compactions?: ContextCompaction[]
  projectId?: string
  conversationId?: string | null
  onOpenSettings?: () => void
}

/** A colored context ring with progressive context, session and allowance details. */
export function ContextUsageIndicator(props: ContextUsageIndicatorProps): JSX.Element {
  // Navigation must discard totals and in-flight requests from the old session.
  return (
    <ContextUsageView key={`${props.projectId ?? ''}:${props.conversationId ?? ''}`} {...props} />
  )
}

/** Own transient hover, modal and request state for one conversation. */
function ContextUsageView({
  usage,
  history = [],
  compactions = [],
  projectId,
  conversationId,
  onOpenSettings,
}: ContextUsageIndicatorProps): JSX.Element {
  const { t } = useTranslation()
  const cm = getClassMap()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(false)
  useEffect(() => {
    if (!preview) return
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPreview(false)
    }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  }, [preview])
  const session = useContextSessionUsage(projectId, conversationId, open || preview)
  const target = usage.backgroundCompactAtTokens ?? usage.compactAtTokens
  const limit = Math.max(1, target ?? usage.contextWindow)
  const ratio = Math.max(0, usage.inputTokens / limit)
  const percent = Math.round(ratio * 100)
  const color = ratio < 0.5 ? cm.textSuccess : ratio < 0.9 ? cm.textWarning : cm.textError
  const tone = ratio < 0.5 ? 'success' : ratio < 0.9 ? 'warning' : 'error'
  const status =
    target != null && ratio >= 1
      ? t('ide.chat.context.atTarget', undefined, { defaultValue: 'At compaction target' })
      : ratio >= 0.9
        ? t('ide.chat.context.nearTarget', undefined, { defaultValue: 'Context nearly full' })
        : t('ide.chat.context.healthy', undefined, { defaultValue: 'Context has room' })
  const title = t('ide.chat.context.title', undefined, { defaultValue: 'Context usage' })
  const targetLabel = target
    ? t('ide.chat.context.target', undefined, { defaultValue: 'Compaction target' })
    : t('ide.chat.context.window', undefined, { defaultValue: 'Context window' })
  const tokenUnit = t('ide.chat.context.tokenUnit', undefined, { defaultValue: 'tokens' })
  const composition = usage.composition
  const categories = sortedCompositionCategories(composition)
  const barCategories = categories.filter((category) => (category.percent ?? 0) > 0)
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
  const samples = mergeContextHistory(history, [usage])
  const chart = buildContextHistoryChart(samples, limit)

  const renderContextSummary = (showWindowSize: boolean): JSX.Element => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div className={cm.flex({ justify: 'between', align: 'baseline', gap: 'md' })}>
        <strong className={cm.textSize('xs')} style={{ fontWeight: 600 }}>
          {status}
        </strong>
        <strong
          className={cm.cn(color, cm.textSize('sm'))}
          style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}
        >
          {percent}%
        </strong>
      </div>
      <div
        className={cm.cn(cm.textMuted, cm.textSize('xs'))}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: '8px',
        }}
      >
        <span>{targetLabel}</span>
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>
          {formatTokenCount(usage.inputTokens)} / {formatTokenCount(limit)} {tokenUnit}
        </span>
      </div>
      <Progress value={percent} color={tone} size="sm" />
      <div
        className={cm.cn(cm.textMuted, cm.textSize('xs'))}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: '8px',
          flexWrap: 'wrap',
          opacity: 0.85,
        }}
      >
        <span>
          {t(
            'ide.chat.context.headroom',
            { tokens: formatTokenCount(Math.max(0, limit - usage.inputTokens)) },
            { defaultValue: '{{tokens}} tokens of headroom' },
          )}
        </span>
        {showWindowSize && (
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            {t(
              'ide.chat.context.windowSize',
              { tokens: formatTokenCount(usage.contextWindow) },
              { defaultValue: 'Model context window: {{tokens}} tokens.' },
            )}
          </span>
        )}
      </div>
    </div>
  )

  return (
    <>
      <div
        style={{ marginLeft: 'auto' }}
        onMouseEnter={() => setPreview(true)}
        onMouseLeave={() => setPreview(false)}
        onFocus={(event) => setPreview(event.target.matches(':focus-visible'))}
        onBlur={() => setPreview(false)}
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
          content={
            <div
              role="button"
              tabIndex={0}
              data-mol-id="chat-context-tooltip-card"
              style={{ display: 'flex', flexDirection: 'column', cursor: 'pointer' }}
              onMouseEnter={() => setPreview(true)}
              onMouseLeave={() => setPreview(false)}
              onClick={() => {
                setPreview(false)
                setOpen(true)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setPreview(false)
                  setOpen(true)
                }
              }}
            >
              <div style={{ padding: '12px 14px 10px' }}>{renderContextSummary(false)}</div>
              <div
                style={{
                  padding: '10px 14px',
                  borderTop: '1px solid rgba(128,128,128,0.16)',
                }}
              >
                <ContextSessionUsage {...session} />
              </div>
              <div
                style={{
                  padding: '8px 14px',
                  borderTop: '1px solid rgba(128,128,128,0.14)',
                  background: 'rgba(128,128,128,0.05)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                }}
              >
                <span className={cm.cn(cm.textMuted, cm.textSize('xs'))}>
                  {t('ide.chat.context.openDetails', undefined, {
                    defaultValue: 'Click for breakdown, history and settings',
                  })}
                </span>
                <svg
                  aria-hidden="true"
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  style={{ flexShrink: 0, opacity: 0.6 }}
                >
                  <path
                    d="M4.5 3l3 3-3 3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            </div>
          }
        >
          <button
            type="button"
            className={cm.cn(cm.button({ variant: 'ghost', size: 'xs' }), cm.touchTarget)}
            style={{ display: 'inline-flex', gap: preview ? 4 : 0 }}
            data-mol-id="chat-context-usage"
            aria-label={`${title}: ${label}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => {
              setPreview(false)
              setOpen(true)
            }}
            onKeyDown={(event) => {
              // Escape is a keyboard event from the focused element, so it
              // belongs on this trigger (the only focusable thing the preview
              // wrapper holds), not on the wrapper div around it.
              if (event.key === 'Escape') setPreview(false)
            }}
          >
            <span
              className={color}
              aria-hidden="true"
              data-ctx-pct=""
              style={{
                width: preview ? 'auto' : 0,
                opacity: preview ? 1 : 0,
                overflow: 'hidden',
                whiteSpace: 'nowrap',
                fontVariantNumeric: 'tabular-nums',
                fontSize: '11px',
                fontWeight: 500,
                transition: 'opacity 150ms',
              }}
            >
              {percent}%
            </span>
            <svg className={color} width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
              <circle
                cx="9"
                cy="9"
                r="8"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                opacity=".15"
              />
              <circle
                cx="9"
                cy="9"
                r="8"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeDasharray={`${16 * Math.PI}`}
                strokeDashoffset={`${16 * Math.PI * (1 - Math.min(ratio, 1))}`}
                transform="rotate(-90 9 9)"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </Tooltip>
      </div>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        size="lg"
        automationId="chat-context-modal"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <section
            data-mol-id="chat-context-overview"
            style={{
              border: '1px solid rgba(128,128,128,0.2)',
              borderRadius: '3px',
              overflow: 'hidden',
            }}
          >
            <div style={{ padding: '14px 16px' }}>
              {renderContextSummary(true)}
              {target != null && (
                <p
                  className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                  style={{ margin: '8px 0 0', opacity: 0.85, lineHeight: 1.45 }}
                >
                  {t('ide.chat.context.targetHelp', undefined, {
                    defaultValue:
                      'Compaction is scheduled around this target; progress can continue while the summary is prepared.',
                  })}
                </p>
              )}
            </div>
            <div
              style={{
                padding: '12px 16px',
                borderTop: '1px solid rgba(128,128,128,0.14)',
              }}
            >
              <ContextSessionUsage {...session} layout="grid" />
            </div>
            {(projectId || onOpenSettings) && (
              <div
                style={{
                  padding: '8px 16px',
                  borderTop: '1px solid rgba(128,128,128,0.14)',
                  background: 'rgba(128,128,128,0.04)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                {projectId && (
                  <button
                    type="button"
                    data-mol-id="chat-context-refresh"
                    className={cm.cn(
                      cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
                      cm.touchTargetCompact,
                    )}
                    disabled={session.loading}
                    onClick={session.refresh}
                  >
                    {t('ide.chat.context.refresh', undefined, { defaultValue: 'Refresh usage' })}
                  </button>
                )}
                {onOpenSettings && (
                  <button
                    type="button"
                    data-mol-id="chat-context-settings"
                    className={cm.cn(
                      cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
                      cm.touchTargetCompact,
                    )}
                    onClick={() => {
                      setOpen(false)
                      onOpenSettings()
                    }}
                  >
                    {t('ide.chat.context.settings', undefined, { defaultValue: 'Chat settings' })}
                  </button>
                )}
              </div>
            )}
          </section>
          {composition && (
            <section
              data-mol-id="chat-context-composition"
              style={{
                border: '1px solid rgba(128,128,128,0.2)',
                borderRadius: '3px',
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: '12px',
                  flexWrap: 'wrap',
                }}
              >
                <h3
                  className={cm.cn(cm.fontWeight('semibold'), cm.textSize('xs'))}
                  style={{ margin: 0 }}
                >
                  {t('ide.chat.context.breakdown', undefined, {
                    defaultValue: 'Request composition',
                  })}
                </h3>
                <p
                  className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                  style={{ margin: 0, fontVariantNumeric: 'tabular-nums' }}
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
                        defaultValue:
                          'Provider usage is pending; current token counts are estimates.',
                      })}
                </p>
              </div>
              {barCategories.length > 0 && (
                <div
                  data-mol-id="chat-context-composition-bar"
                  aria-hidden="true"
                  style={{
                    display: 'flex',
                    gap: '2px',
                    height: '8px',
                    borderRadius: '9999px',
                    overflow: 'hidden',
                    background: 'rgba(128,128,128,0.12)',
                  }}
                >
                  {barCategories.map((category) => (
                    <span
                      key={category.id}
                      style={{
                        flexGrow: category.percent ?? 0,
                        flexBasis: 0,
                        minWidth: '3px',
                        background: contextCategoryColor(category.id),
                      }}
                    />
                  ))}
                </div>
              )}
              <div style={{ overflowX: 'auto' }}>
                <table
                  className={cm.table}
                  style={{ textAlign: 'left', borderCollapse: 'collapse', fontSize: '12px' }}
                >
                  <caption className={cm.srOnly}>
                    {t('ide.chat.context.breakdown', undefined, {
                      defaultValue: 'Request composition',
                    })}
                  </caption>
                  <thead className={cm.tableHeader}>
                    <tr style={{ borderColor: 'rgba(128,128,128,0.16)' }}>
                      <th
                        className={cm.tableHead}
                        style={{ height: 'auto', padding: '6px 8px', fontSize: '11px' }}
                      >
                        {t('ide.chat.context.category', undefined, { defaultValue: 'Category' })}
                      </th>
                      <th
                        className={cm.tableHead}
                        style={{
                          height: 'auto',
                          padding: '6px 8px',
                          fontSize: '11px',
                          textAlign: 'right',
                        }}
                      >
                        {t('ide.chat.context.tokens', undefined, { defaultValue: 'Est. tokens' })}
                      </th>
                      <th
                        className={cm.tableHead}
                        style={{
                          height: 'auto',
                          padding: '6px 8px',
                          fontSize: '11px',
                          textAlign: 'right',
                        }}
                      >
                        {t('ide.chat.context.share', undefined, { defaultValue: 'Share' })}
                      </th>
                      <th
                        className={cm.tableHead}
                        style={{
                          height: 'auto',
                          padding: '6px 8px',
                          fontSize: '11px',
                          textAlign: 'right',
                        }}
                      >
                        {t('ide.chat.context.bytes', undefined, { defaultValue: 'Bytes' })}
                      </th>
                    </tr>
                  </thead>
                  <tbody className={cm.tableBody}>
                    {categories.map((category) => (
                      <tr
                        key={category.id}
                        className={cm.tableRow}
                        style={{ borderColor: 'rgba(128,128,128,0.16)' }}
                      >
                        <th
                          scope="row"
                          className={cm.tableCell}
                          style={{ padding: '6px 8px', fontWeight: 500 }}
                        >
                          <span
                            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                width: '8px',
                                height: '8px',
                                borderRadius: '50%',
                                flexShrink: 0,
                                background: contextCategoryColor(category.id),
                              }}
                            />
                            {contextCategoryLabel(t, category.id)}
                          </span>
                        </th>
                        <td
                          className={cm.tableCell}
                          style={{
                            padding: '6px 8px',
                            textAlign: 'right',
                            fontVariantNumeric: 'tabular-nums',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {category.estimatedTokens?.toLocaleString() ?? '—'}
                          {category.unknownItems > 0 ? ' + ?' : ''}
                        </td>
                        <td
                          className={cm.tableCell}
                          style={{
                            padding: '6px 8px',
                            textAlign: 'right',
                            fontVariantNumeric: 'tabular-nums',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'flex-end',
                              gap: '6px',
                            }}
                          >
                            {category.percent != null && (
                              <span
                                aria-hidden="true"
                                style={{
                                  width: '36px',
                                  height: '4px',
                                  borderRadius: '9999px',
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
                                    borderRadius: '9999px',
                                    background: contextCategoryColor(category.id),
                                  }}
                                />
                              </span>
                            )}
                            <span>{category.percent == null ? '—' : `${category.percent}%`}</span>
                          </span>
                        </td>
                        <td
                          className={cm.cn(cm.tableCell, cm.textMuted)}
                          style={{
                            padding: '6px 8px',
                            textAlign: 'right',
                            fontVariantNumeric: 'tabular-nums',
                            whiteSpace: 'nowrap',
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
                className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                style={{ margin: 0, opacity: 0.85, lineHeight: 1.45 }}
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
              {(composition.unknownTokenItems > 0 || composition.serializationFailures > 0) && (
                <p
                  className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                  style={{
                    margin: 0,
                    padding: '6px 10px',
                    borderRadius: '3px',
                    border: '1px solid rgba(227,179,65,0.32)',
                    background: 'rgba(227,179,65,0.08)',
                    lineHeight: 1.45,
                  }}
                >
                  {t('ide.chat.context.unknown', undefined, {
                    defaultValue:
                      'Some image, attachment, or unmeasurable content has an unknown token cost and is excluded from estimated shares.',
                  })}
                </p>
              )}
            </section>
          )}
          {chart && (
            <figure
              data-mol-id="chat-context-history"
              style={{
                margin: 0,
                border: '1px solid rgba(128,128,128,0.2)',
                borderRadius: '3px',
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <figcaption
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: '12px',
                }}
              >
                <span className={cm.cn(cm.fontWeight('semibold'), cm.textSize('xs'))}>
                  {t(
                    'ide.chat.context.history',
                    { count: chart.count },
                    { defaultValue: 'Context over time · {{count}} requests' },
                  )}
                </span>
                <span
                  className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {formatTokenCount(chart.maxTokens)} {tokenUnit}
                </span>
              </figcaption>
              <svg
                className={color}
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
                  strokeWidth="1"
                />
                <line
                  x1="8"
                  x2="312"
                  y1="48"
                  y2="48"
                  stroke="currentColor"
                  opacity=".12"
                  strokeWidth="1"
                />
                <line
                  x1="8"
                  x2="312"
                  y1="88"
                  y2="88"
                  stroke="currentColor"
                  opacity=".16"
                  strokeWidth="1"
                />
                <line
                  x1="8"
                  x2="312"
                  y1={chart.targetY}
                  y2={chart.targetY}
                  stroke="currentColor"
                  opacity=".45"
                  strokeWidth="1"
                  strokeDasharray="4 3"
                />
                <polygon points={chart.areaPoints} fill="currentColor" opacity=".12" />
                <polyline
                  points={chart.points}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <circle cx={chart.lastX} cy={chart.lastY} r="3" fill="currentColor" />
              </svg>
              <div
                className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                <span>{chart.start ? new Date(chart.start).toLocaleTimeString() : ''}</span>
                <span>{chart.end ? new Date(chart.end).toLocaleTimeString() : ''}</span>
              </div>
            </figure>
          )}
          {compactions.length > 0 && (
            <details
              data-mol-id="chat-context-compactions"
              style={{
                border: '1px solid rgba(128,128,128,0.2)',
                borderRadius: '3px',
                overflow: 'hidden',
              }}
            >
              <summary
                className={cm.cn(cm.fontWeight('medium'), cm.textSize('xs'))}
                style={{ padding: '9px 14px', cursor: 'pointer', userSelect: 'none' }}
              >
                {t(
                  'ide.chat.context.compactions',
                  { count: compactions.length },
                  { defaultValue: 'Completed compactions: {{count}}' },
                )}
              </summary>
              <ul
                style={{
                  listStyle: 'none',
                  margin: 0,
                  padding: '6px 14px 10px',
                  borderTop: '1px solid rgba(128,128,128,0.14)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                }}
              >
                {compactions.map((event, index) => (
                  <li
                    key={`${event.at}-${index}`}
                    className={cm.cn(cm.textMuted, cm.textSize('xs'))}
                    style={{ fontVariantNumeric: 'tabular-nums' }}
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
          )}
        </div>
      </Modal>
    </>
  )
}

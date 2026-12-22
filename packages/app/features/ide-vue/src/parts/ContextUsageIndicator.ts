/**
 * A colored context ring with progressive context, session and allowance
 * details — the Vue counterpart of `@molecule/app-ide-react`'s
 * `ContextUsageIndicator` (see that file for the design notes): the same props
 * (React names), the same DOM for the same input, the same callbacks and
 * service calls.
 *
 * @module
 */

import { defineComponent, h, onUnmounted, type PropType, ref, type VNodeChild, watch } from 'vue'

import type { ContextCompaction, ContextUsage } from '@molecule/app-ai-chat'
import { formatTokenCount } from '@molecule/app-ai-models'
import {
  buildContextHistoryChart,
  contextCategoryColor,
  contextCategoryLabel,
  mergeContextHistory,
  sortedCompositionCategories,
} from '@molecule/app-ide-panel-logic/panels'
import { getClassMap } from '@molecule/app-ui'
import { Modal, Progress, Tooltip } from '@molecule/app-ui-vue'
import { useTranslation } from '@molecule/app-vue'

import { ContextSessionUsage, useContextSessionUsage } from './ContextSessionUsage.js'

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

/** Whether a bubbling over/out crossing counts as an enter/leave. */
function crossedBoundary(element: HTMLElement, event: MouseEvent): boolean {
  return !element.contains(event.relatedTarget as Node)
}

/**
 * The stateful view for one conversation: owns the hover preview and the
 * details modal, and loads the session totals while either is showing.
 */
const ContextUsageView = defineComponent({
  name: 'ContextUsageView',
  props: {
    usage: { type: Object as PropType<ContextUsage>, required: true },
    history: { type: Array as PropType<ContextUsage[]>, required: false, default: () => [] },
    compactions: {
      type: Array as PropType<ContextCompaction[]>,
      required: false,
      default: () => [],
    },
    projectId: {
      type: String as PropType<string | undefined>,
      required: false,
      default: undefined,
    },
    conversationId: {
      type: [String, null] as PropType<string | null | undefined>,
      required: false,
      default: undefined,
    },
    onOpenSettings: {
      type: Function as PropType<(() => void) | undefined>,
      required: false,
      default: undefined,
    },
  },
  setup(props) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const preview = ref(false)
    const open = ref(false)

    const onDocumentKeydown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') preview.value = false
    }
    watch(preview, (visible) => {
      if (typeof document === 'undefined') return
      if (visible) document.addEventListener('keydown', onDocumentKeydown)
      else document.removeEventListener('keydown', onDocumentKeydown)
    })
    onUnmounted(() => {
      if (typeof document === 'undefined') return
      document.removeEventListener('keydown', onDocumentKeydown)
    })

    const session = useContextSessionUsage(
      (): string | undefined => props.projectId,
      (): string | null | undefined => props.conversationId,
      (): boolean => open.value || preview.value,
    )

    return (): VNodeChild => {
      const usage = props.usage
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
      const samples = mergeContextHistory(props.history, [usage])
      const chart = buildContextHistoryChart(samples, limit)

      const renderContextSummary = (showWindowSize: boolean): VNodeChild =>
        h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } }, [
          h('div', { class: cm.flex({ justify: 'between', align: 'baseline', gap: 'md' }) }, [
            h('strong', { class: cm.textSize('xs'), style: { 'font-weight': '600' } }, [status]),
            h(
              'strong',
              {
                class: cm.cn(color, cm.textSize('sm')),
                style: { 'font-variant-numeric': 'tabular-nums', 'font-weight': '600' },
              },
              [`${percent}%`],
            ),
          ]),
          h(
            'div',
            {
              class: cm.cn(cm.textMuted, cm.textSize('xs')),
              style: {
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'baseline',
                gap: '8px',
              },
            },
            [
              h('span', [targetLabel]),
              h('span', { style: { 'font-variant-numeric': 'tabular-nums' } }, [
                `${formatTokenCount(usage.inputTokens)} / ${formatTokenCount(limit)} ${tokenUnit}`,
              ]),
            ],
          ),
          h(Progress, { value: percent, color: tone, size: 'sm' }),
          h(
            'div',
            {
              class: cm.cn(cm.textMuted, cm.textSize('xs')),
              style: {
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'baseline',
                gap: '8px',
                'flex-wrap': 'wrap',
                opacity: '0.85',
              },
            },
            [
              h('span', [
                t(
                  'ide.chat.context.headroom',
                  { tokens: formatTokenCount(Math.max(0, limit - usage.inputTokens)) },
                  { defaultValue: '{{tokens}} tokens of headroom' },
                ),
              ]),
              showWindowSize
                ? h('span', { style: { 'font-variant-numeric': 'tabular-nums' } }, [
                    t(
                      'ide.chat.context.windowSize',
                      { tokens: formatTokenCount(usage.contextWindow) },
                      { defaultValue: 'Model context window: {{tokens}} tokens.' },
                    ),
                  ])
                : null,
            ],
          ),
        ])

      const historyFigure = chart
        ? h(
            'figure',
            {
              'data-mol-id': 'chat-context-history',
              style: {
                margin: '0px',
                border: '1px solid rgba(128,128,128,0.2)',
                'border-radius': '3px',
                padding: '12px 14px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
              },
            },
            [
              h(
                'figcaption',
                {
                  style: {
                    display: 'flex',
                    'align-items': 'baseline',
                    'justify-content': 'space-between',
                    gap: '12px',
                  },
                },
                [
                  h('span', { class: cm.cn(cm.fontWeight('semibold'), cm.textSize('xs')) }, [
                    t(
                      'ide.chat.context.history',
                      { count: chart.count },
                      { defaultValue: 'Context over time · {{count}} requests' },
                    ),
                  ]),
                  h(
                    'span',
                    {
                      class: cm.cn(cm.textMuted, cm.textSize('xs')),
                      style: { 'font-variant-numeric': 'tabular-nums' },
                    },
                    [`${formatTokenCount(chart.maxTokens)} ${tokenUnit}`],
                  ),
                ],
              ),
              h(
                'svg',
                {
                  class: color,
                  viewBox: '0 0 320 96',
                  role: 'img',
                  'aria-label': t('ide.chat.context.chart', undefined, {
                    defaultValue: 'Input tokens over time; dashed line marks the current target',
                  }),
                  style: { width: '100%', height: '112px', display: 'block' },
                },
                [
                  h('line', {
                    x1: '8',
                    x2: '312',
                    y1: '8',
                    y2: '8',
                    stroke: 'currentColor',
                    opacity: '.12',
                    'stroke-width': '1',
                  }),
                  h('line', {
                    x1: '8',
                    x2: '312',
                    y1: '48',
                    y2: '48',
                    stroke: 'currentColor',
                    opacity: '.12',
                    'stroke-width': '1',
                  }),
                  h('line', {
                    x1: '8',
                    x2: '312',
                    y1: '88',
                    y2: '88',
                    stroke: 'currentColor',
                    opacity: '.16',
                    'stroke-width': '1',
                  }),
                  h('line', {
                    x1: '8',
                    x2: '312',
                    y1: chart.targetY,
                    y2: chart.targetY,
                    stroke: 'currentColor',
                    opacity: '.45',
                    'stroke-width': '1',
                    'stroke-dasharray': '4 3',
                  }),
                  h('polygon', {
                    points: chart.areaPoints,
                    fill: 'currentColor',
                    opacity: '.12',
                  }),
                  h('polyline', {
                    points: chart.points,
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-width': '2',
                    'stroke-linecap': 'round',
                    'stroke-linejoin': 'round',
                  }),
                  h('circle', {
                    cx: chart.lastX,
                    cy: chart.lastY,
                    r: '3',
                    fill: 'currentColor',
                  }),
                ],
              ),
              h(
                'div',
                {
                  class: cm.cn(cm.textMuted, cm.textSize('xs')),
                  style: {
                    display: 'flex',
                    'justify-content': 'space-between',
                    'font-variant-numeric': 'tabular-nums',
                  },
                },
                [
                  h('span', [chart.start ? new Date(chart.start).toLocaleTimeString() : '']),
                  h('span', [chart.end ? new Date(chart.end).toLocaleTimeString() : '']),
                ],
              ),
            ],
          )
        : null

      const compactions =
        props.compactions.length > 0
          ? h(
              'details',
              {
                'data-mol-id': 'chat-context-compactions',
                style: {
                  border: '1px solid rgba(128,128,128,0.2)',
                  'border-radius': '3px',
                  overflow: 'hidden',
                },
              },
              [
                h(
                  'summary',
                  {
                    class: cm.cn(cm.fontWeight('medium'), cm.textSize('xs')),
                    style: { padding: '9px 14px', cursor: 'pointer', 'user-select': 'none' },
                  },
                  [
                    t(
                      'ide.chat.context.compactions',
                      { count: props.compactions.length },
                      { defaultValue: 'Completed compactions: {{count}}' },
                    ),
                  ],
                ),
                h(
                  'ul',
                  {
                    style: {
                      'list-style': 'none',
                      margin: '0px',
                      padding: '6px 14px 10px',
                      'border-top': '1px solid rgba(128,128,128,0.14)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '4px',
                    },
                  },
                  props.compactions.map((event, index) =>
                    h(
                      'li',
                      {
                        key: `${event.at}-${index}`,
                        class: cm.cn(cm.textMuted, cm.textSize('xs')),
                        style: { 'font-variant-numeric': 'tabular-nums' },
                      },
                      t(
                        'ide.chat.context.compaction',
                        {
                          at: new Date(event.at).toLocaleTimeString(),
                          before: event.beforeChars.toLocaleString(),
                          after: event.afterChars.toLocaleString(),
                          seconds: Math.round(event.elapsedMs / 1000),
                        },
                        {
                          defaultValue: '{{at}} · {{before}} → {{after}} characters · {{seconds}}s',
                        },
                      ),
                    ),
                  ),
                ),
              ],
            )
          : null

      const compositionSection = composition
        ? h(
            'section',
            {
              'data-mol-id': 'chat-context-composition',
              style: {
                border: '1px solid rgba(128,128,128,0.2)',
                'border-radius': '3px',
                padding: '12px 14px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              },
            },
            [
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    'align-items': 'baseline',
                    'justify-content': 'space-between',
                    gap: '12px',
                    'flex-wrap': 'wrap',
                  },
                },
                [
                  h(
                    'h3',
                    {
                      class: cm.cn(cm.fontWeight('semibold'), cm.textSize('xs')),
                      style: { margin: '0px' },
                    },
                    [
                      t('ide.chat.context.breakdown', undefined, {
                        defaultValue: 'Request composition',
                      }),
                    ],
                  ),
                  h(
                    'p',
                    {
                      class: cm.cn(cm.textMuted, cm.textSize('xs')),
                      style: { margin: '0px', 'font-variant-numeric': 'tabular-nums' },
                    },
                    [
                      composition.actualInputTokens != null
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
                          }),
                    ],
                  ),
                ],
              ),
              barCategories.length > 0
                ? h(
                    'div',
                    {
                      'data-mol-id': 'chat-context-composition-bar',
                      'aria-hidden': 'true',
                      style: {
                        display: 'flex',
                        gap: '2px',
                        height: '8px',
                        'border-radius': '9999px',
                        overflow: 'hidden',
                        background: 'rgba(128,128,128,0.12)',
                      },
                    },
                    barCategories.map((category) =>
                      h('span', {
                        key: category.id,
                        style: {
                          'flex-grow': `${category.percent ?? 0}`,
                          'flex-basis': '0px',
                          'min-width': '3px',
                          background: contextCategoryColor(category.id),
                        },
                      }),
                    ),
                  )
                : null,
              h('div', { style: { 'overflow-x': 'auto' } }, [
                h(
                  'table',
                  {
                    class: cm.table,
                    style: {
                      'text-align': 'left',
                      'border-collapse': 'collapse',
                      'font-size': '12px',
                    },
                  },
                  [
                    h('caption', { class: cm.srOnly }, [
                      t('ide.chat.context.breakdown', undefined, {
                        defaultValue: 'Request composition',
                      }),
                    ]),
                    h('thead', { class: cm.tableHeader }, [
                      h('tr', { style: { 'border-color': 'rgba(128,128,128,0.16)' } }, [
                        h(
                          'th',
                          {
                            class: cm.tableHead,
                            style: { height: 'auto', padding: '6px 8px', 'font-size': '11px' },
                          },
                          [t('ide.chat.context.category', undefined, { defaultValue: 'Category' })],
                        ),
                        h(
                          'th',
                          {
                            class: cm.tableHead,
                            style: {
                              height: 'auto',
                              padding: '6px 8px',
                              'font-size': '11px',
                              'text-align': 'right',
                            },
                          },
                          [
                            t('ide.chat.context.tokens', undefined, {
                              defaultValue: 'Est. tokens',
                            }),
                          ],
                        ),
                        h(
                          'th',
                          {
                            class: cm.tableHead,
                            style: {
                              height: 'auto',
                              padding: '6px 8px',
                              'font-size': '11px',
                              'text-align': 'right',
                            },
                          },
                          [t('ide.chat.context.share', undefined, { defaultValue: 'Share' })],
                        ),
                        h(
                          'th',
                          {
                            class: cm.tableHead,
                            style: {
                              height: 'auto',
                              padding: '6px 8px',
                              'font-size': '11px',
                              'text-align': 'right',
                            },
                          },
                          [t('ide.chat.context.bytes', undefined, { defaultValue: 'Bytes' })],
                        ),
                      ]),
                    ]),
                    h(
                      'tbody',
                      { class: cm.tableBody },
                      categories.map((category) =>
                        h(
                          'tr',
                          {
                            key: category.id,
                            class: cm.tableRow,
                            style: { 'border-color': 'rgba(128,128,128,0.16)' },
                          },
                          [
                            h(
                              'th',
                              {
                                scope: 'row',
                                class: cm.tableCell,
                                style: { padding: '6px 8px', 'font-weight': '500' },
                              },
                              [
                                h(
                                  'span',
                                  {
                                    style: {
                                      display: 'inline-flex',
                                      'align-items': 'center',
                                      gap: '8px',
                                    },
                                  },
                                  [
                                    h('span', {
                                      'aria-hidden': 'true',
                                      style: {
                                        width: '8px',
                                        height: '8px',
                                        'border-radius': '50%',
                                        'flex-shrink': '0',
                                        background: contextCategoryColor(category.id),
                                      },
                                    }),
                                    contextCategoryLabel(t, category.id),
                                  ],
                                ),
                              ],
                            ),
                            h(
                              'td',
                              {
                                class: cm.tableCell,
                                style: {
                                  padding: '6px 8px',
                                  'text-align': 'right',
                                  'font-variant-numeric': 'tabular-nums',
                                  'white-space': 'nowrap',
                                },
                              },
                              [
                                `${category.estimatedTokens?.toLocaleString() ?? '—'}${category.unknownItems > 0 ? ' + ?' : ''}`,
                              ],
                            ),
                            h(
                              'td',
                              {
                                class: cm.tableCell,
                                style: {
                                  padding: '6px 8px',
                                  'text-align': 'right',
                                  'font-variant-numeric': 'tabular-nums',
                                  'white-space': 'nowrap',
                                },
                              },
                              [
                                h(
                                  'span',
                                  {
                                    style: {
                                      display: 'inline-flex',
                                      'align-items': 'center',
                                      'justify-content': 'flex-end',
                                      gap: '6px',
                                    },
                                  },
                                  [
                                    category.percent != null
                                      ? h(
                                          'span',
                                          {
                                            'aria-hidden': 'true',
                                            style: {
                                              width: '36px',
                                              height: '4px',
                                              'border-radius': '9999px',
                                              overflow: 'hidden',
                                              background: 'rgba(128,128,128,0.16)',
                                              display: 'inline-block',
                                            },
                                          },
                                          [
                                            h('span', {
                                              style: {
                                                display: 'block',
                                                width: `${Math.min(100, Math.max(0, category.percent))}%`,
                                                height: '100%',
                                                'border-radius': '9999px',
                                                background: contextCategoryColor(category.id),
                                              },
                                            }),
                                          ],
                                        )
                                      : null,
                                    h('span', [
                                      category.percent == null ? '—' : `${category.percent}%`,
                                    ]),
                                  ],
                                ),
                              ],
                            ),
                            h(
                              'td',
                              {
                                class: cm.cn(cm.tableCell, cm.textMuted),
                                style: {
                                  padding: '6px 8px',
                                  'text-align': 'right',
                                  'font-variant-numeric': 'tabular-nums',
                                  'white-space': 'nowrap',
                                },
                              },
                              [category.bytes.toLocaleString()],
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ]),
              h(
                'p',
                {
                  class: cm.cn(cm.textMuted, cm.textSize('xs')),
                  style: { margin: '0px', opacity: '0.85', 'line-height': '1.45' },
                },
                [
                  t(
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
                  ),
                ],
              ),
              composition.unknownTokenItems > 0 || composition.serializationFailures > 0
                ? h(
                    'p',
                    {
                      class: cm.cn(cm.textMuted, cm.textSize('xs')),
                      style: {
                        margin: '0px',
                        padding: '6px 10px',
                        'border-radius': '3px',
                        border: '1px solid rgba(227,179,65,0.32)',
                        background: 'rgba(227,179,65,0.08)',
                        'line-height': '1.45',
                      },
                    },
                    [
                      t('ide.chat.context.unknown', undefined, {
                        defaultValue:
                          'Some image, attachment, or unmeasurable content has an unknown token cost and is excluded from estimated shares.',
                      }),
                    ],
                  )
                : null,
            ],
          )
        : null

      return [
        h(
          'div',
          {
            style: { 'margin-left': 'auto' },
            onMouseover: (event: MouseEvent) => {
              if (crossedBoundary(event.currentTarget as HTMLElement, event)) preview.value = true
            },
            onMouseout: (event: MouseEvent) => {
              if (crossedBoundary(event.currentTarget as HTMLElement, event)) preview.value = false
            },
            onFocusin: (event: FocusEvent) => {
              const el = event.target as HTMLElement
              try {
                preview.value = typeof el.matches === 'function' && el.matches(':focus-visible')
              } catch (_error) {
                // :focus-visible unsupported here — don't show on focus; hover still applies.
              }
            },
            onFocusout: () => {
              preview.value = false
            },
          },
          [
            h(
              Tooltip,
              {
                placement: 'top-end',
                automationId: 'chat-context-tooltip',
                style: {
                  ...(open.value ? { display: 'none' } : {}),
                  width: '312px',
                  'max-width': 'calc(100vw - 32px)',
                  'white-space': 'normal',
                  padding: '0px',
                  'border-radius': '3px',
                  'box-shadow': '0 12px 32px rgba(0, 0, 0, 0.28)',
                },
                content: h(
                  'div',
                  {
                    role: 'button',
                    tabindex: 0,
                    'data-mol-id': 'chat-context-tooltip-card',
                    style: { display: 'flex', 'flex-direction': 'column', cursor: 'pointer' },
                    onMouseover: (event: MouseEvent) => {
                      if (crossedBoundary(event.currentTarget as HTMLElement, event))
                        preview.value = true
                    },
                    onMouseout: (event: MouseEvent) => {
                      if (crossedBoundary(event.currentTarget as HTMLElement, event))
                        preview.value = false
                    },
                    onClick: () => {
                      preview.value = false
                      open.value = true
                    },
                    onKeydown: (event: KeyboardEvent) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        preview.value = false
                        open.value = true
                      }
                    },
                  },
                  [
                    h('div', { style: { padding: '12px 14px 10px' } }, [
                      renderContextSummary(false),
                    ]),
                    h(
                      'div',
                      {
                        style: {
                          padding: '10px 14px',
                          'border-top': '1px solid rgba(128,128,128,0.16)',
                        },
                      },
                      [
                        h(ContextSessionUsage, {
                          data: session.data.value,
                          loading: session.loading.value,
                          failed: session.failed.value,
                        }),
                      ],
                    ),
                    h(
                      'div',
                      {
                        style: {
                          padding: '8px 14px',
                          'border-top': '1px solid rgba(128,128,128,0.14)',
                          background: 'rgba(128,128,128,0.05)',
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                          gap: '8px',
                        },
                      },
                      [
                        h('span', { class: cm.cn(cm.textMuted, cm.textSize('xs')) }, [
                          t('ide.chat.context.openDetails', undefined, {
                            defaultValue: 'Click for breakdown, history and settings',
                          }),
                        ]),
                        h(
                          'svg',
                          {
                            'aria-hidden': 'true',
                            width: '12',
                            height: '12',
                            viewBox: '0 0 12 12',
                            style: { 'flex-shrink': '0', opacity: '0.6' },
                          },
                          [
                            h('path', {
                              d: 'M4.5 3l3 3-3 3',
                              fill: 'none',
                              stroke: 'currentColor',
                              'stroke-width': '1.5',
                              'stroke-linecap': 'round',
                              'stroke-linejoin': 'round',
                            }),
                          ],
                        ),
                      ],
                    ),
                  ],
                ),
              },
              () =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: cm.cn(cm.button({ variant: 'ghost', size: 'xs' }), cm.touchTarget),
                    style: triggerStyle(preview.value),
                    'data-mol-id': 'chat-context-usage',
                    'aria-label': `${title}: ${label}`,
                    'aria-haspopup': 'dialog',
                    'aria-expanded': open.value,
                    onClick: () => {
                      preview.value = false
                      open.value = true
                    },
                    onKeydown: (event: KeyboardEvent) => {
                      if (event.key === 'Escape') preview.value = false
                    },
                  },
                  [
                    h(
                      'span',
                      {
                        class: color,
                        'aria-hidden': 'true',
                        'data-ctx-pct': '',
                        style: pctStyle(preview.value),
                      },
                      [`${percent}%`],
                    ),
                    h(
                      'svg',
                      {
                        class: color,
                        width: '18',
                        height: '18',
                        viewBox: '0 0 18 18',
                        'aria-hidden': 'true',
                      },
                      [
                        h('circle', {
                          cx: '9',
                          cy: '9',
                          r: '8',
                          fill: 'none',
                          stroke: 'currentColor',
                          'stroke-width': '2',
                          opacity: '.15',
                        }),
                        h('circle', {
                          cx: '9',
                          cy: '9',
                          r: '8',
                          fill: 'none',
                          stroke: 'currentColor',
                          'stroke-width': '2',
                          'stroke-dasharray': `${16 * Math.PI}`,
                          'stroke-dashoffset': `${16 * Math.PI * (1 - Math.min(ratio, 1))}`,
                          transform: 'rotate(-90 9 9)',
                          'stroke-linecap': 'round',
                        }),
                      ],
                    ),
                  ],
                ),
            ),
          ],
        ),
        h(
          Modal,
          {
            open: open.value,
            onClose: () => {
              open.value = false
            },
            title,
            size: 'lg',
            automationId: 'chat-context-modal',
          },
          () =>
            h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
              h(
                'section',
                {
                  'data-mol-id': 'chat-context-overview',
                  style: {
                    border: '1px solid rgba(128,128,128,0.2)',
                    'border-radius': '3px',
                    overflow: 'hidden',
                  },
                },
                [
                  h('div', { style: { padding: '14px 16px' } }, [
                    renderContextSummary(true),
                    target != null
                      ? h(
                          'p',
                          {
                            class: cm.cn(cm.textMuted, cm.textSize('xs')),
                            style: {
                              margin: '8px 0px 0px',
                              opacity: '0.85',
                              'line-height': '1.45',
                            },
                          },
                          [
                            t('ide.chat.context.targetHelp', undefined, {
                              defaultValue:
                                'Compaction is scheduled around this target; progress can continue while the summary is prepared.',
                            }),
                          ],
                        )
                      : null,
                  ]),
                  h(
                    'div',
                    {
                      style: {
                        padding: '12px 16px',
                        'border-top': '1px solid rgba(128,128,128,0.14)',
                      },
                    },
                    [
                      h(ContextSessionUsage, {
                        data: session.data.value,
                        loading: session.loading.value,
                        failed: session.failed.value,
                        layout: 'grid',
                      }),
                    ],
                  ),
                  props.projectId || props.onOpenSettings
                    ? h(
                        'div',
                        {
                          style: {
                            padding: '8px 16px',
                            'border-top': '1px solid rgba(128,128,128,0.14)',
                            background: 'rgba(128,128,128,0.04)',
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'flex-end',
                            gap: '8px',
                            'flex-wrap': 'wrap',
                          },
                        },
                        [
                          props.projectId
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  'data-mol-id': 'chat-context-refresh',
                                  class: cm.cn(
                                    cm.button({
                                      variant: 'outline',
                                      color: 'secondary',
                                      size: 'xs',
                                    }),
                                    cm.touchTargetCompact,
                                  ),
                                  disabled: session.loading.value,
                                  onClick: () => session.refresh(),
                                },
                                [
                                  t('ide.chat.context.refresh', undefined, {
                                    defaultValue: 'Refresh usage',
                                  }),
                                ],
                              )
                            : null,
                          props.onOpenSettings
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  'data-mol-id': 'chat-context-settings',
                                  class: cm.cn(
                                    cm.button({
                                      variant: 'outline',
                                      color: 'secondary',
                                      size: 'xs',
                                    }),
                                    cm.touchTargetCompact,
                                  ),
                                  onClick: () => {
                                    open.value = false
                                    props.onOpenSettings?.()
                                  },
                                },
                                [
                                  t('ide.chat.context.settings', undefined, {
                                    defaultValue: 'Chat settings',
                                  }),
                                ],
                              )
                            : null,
                        ],
                      )
                    : null,
                ],
              ),
              compositionSection,
              historyFigure,
              compactions,
            ]),
        ),
      ]
    }
  },
})

/**
 * A colored context ring with progressive context, session and allowance
 * details.
 */
export const ContextUsageIndicator = defineComponent({
  name: 'ContextUsageIndicator',
  props: {
    usage: { type: Object as PropType<ContextUsage>, required: true },
    history: { type: Array as PropType<ContextUsage[]>, required: false, default: () => [] },
    compactions: {
      type: Array as PropType<ContextCompaction[]>,
      required: false,
      default: () => [],
    },
    projectId: {
      type: String as PropType<string | undefined>,
      required: false,
      default: undefined,
    },
    conversationId: {
      type: [String, null] as PropType<string | null | undefined>,
      required: false,
      default: undefined,
    },
    onOpenSettings: {
      type: Function as PropType<(() => void) | undefined>,
      required: false,
      default: undefined,
    },
  },
  setup(props) {
    return (): VNodeChild => {
      return h(ContextUsageView, {
        key: `${props.projectId ?? ''}:${props.conversationId ?? ''}`,
        usage: props.usage,
        history: props.history,
        compactions: props.compactions,
        projectId: props.projectId,
        conversationId: props.conversationId,
        onOpenSettings: props.onOpenSettings,
      })
    }
  },
})

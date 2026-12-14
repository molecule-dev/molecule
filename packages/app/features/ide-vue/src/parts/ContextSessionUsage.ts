/**
 * The consistent session-and-allowance rows for the context tooltip and
 * modal: what the current conversation spent (prompt and output tokens, a
 * live mark while the turn streams) and what remains of the project owner's
 * AI allowance (the percent, its window, and when it resets).
 *
 * Vue counterpart of `@molecule/app-ide-react`'s `ContextSessionUsage` (see
 * that file for the design notes): the same props (React names), the same DOM
 * for the same input. Presentational — the totals arrive whole as props; the
 * load-on-hover fetch is the `useContextSessionUsage` composable beside it,
 * the counterpart of React's hook of the same name.
 *
 * Styling uses `getClassMap()` (`cm.*`); inline styles match React verbatim.
 * All user-facing text goes through `t()`.
 *
 * @module
 */

import { defineComponent, h, type PropType, type Ref, ref, type VNodeChild, watch } from 'vue'

import {
  allowanceRemainingTone,
  type ChatUsageTokens,
  formatTokenTotal,
  totalPromptTokens,
} from '@molecule/app-ide-panel-logic/panels'
import { getClassMap } from '@molecule/app-ui'
import { useHttpClient, useTranslation } from '@molecule/app-vue'

/** The usage the hook loads from `GET /projects/:id/chat-usage`. */
export interface SessionUsage extends ChatUsageTokens {
  /** The owner's remaining-allowance percent spent, when the plan meters it. */
  allowancePercent?: number | null
  /** When the allowance window rolls over (epoch milliseconds). */
  allowanceResetAt?: number | null
  /** The allowance's window: monthly against the billing period, or daily. */
  allowanceWindow?: 'daily' | 'billing-period'
  /** The model the conversation ran on. */
  model?: string
  /** Whether the conversation's turn is streaming right now. */
  streaming?: boolean
}

/** Props for {@link ContextSessionUsage} — the React prop names, React's own contract. */
export interface ContextSessionUsageProps {
  /** The loaded usage, or `null` before the first reply. */
  data: SessionUsage | null
  /** Whether a load is in flight (shown only while there is nothing to show). */
  loading: boolean
  /** Whether the last refresh failed (stated on the allowance row). */
  failed: boolean
  /** Stack vertically (tooltip default) or arrange as a 2-column auto-fit grid (modal). */
  layout?: 'stack' | 'grid'
}

/** How often the composable re-fetches while its summary is visible. */
const REFRESH_INTERVAL_MS = 15_000

/**
 * Loads the existing conversation totals only while their summary is visible.
 *
 * @param projectId - The project whose chat usage to load, or a getter of it.
 * @param conversationId - The conversation to scope the totals to, or a getter of it.
 * @param active - Whether the summary is visible, or a getter of it.
 * @returns The loaded refs and `refresh()`.
 */
export function useContextSessionUsage(
  projectId: string | undefined | (() => string | undefined),
  conversationId: string | null | undefined | (() => string | null | undefined),
  active: boolean | (() => boolean),
): {
  data: Ref<SessionUsage | null>
  loading: Ref<boolean>
  failed: Ref<boolean>
  refresh: () => void
} {
  const http = useHttpClient()
  const data = ref<SessionUsage | null>(null)
  const loading = ref(false)
  const failed = ref(false)
  const revision = ref(0)

  const readProject = (): string | undefined =>
    typeof projectId === 'function' ? projectId() : projectId
  const readConversation = (): string | null | undefined =>
    typeof conversationId === 'function' ? conversationId() : conversationId
  const readActive = (): boolean => (typeof active === 'function' ? active() : active)

  watch(
    () => [readProject(), readConversation(), readActive(), revision.value] as const,
    ([project, conversation, isActive], _previous, onCleanup) => {
      if (!project || !isActive) return
      const controller = new AbortController()
      let pending = false

      const load = async (): Promise<void> => {
        if (pending) return
        pending = true
        loading.value = true
        failed.value = false
        try {
          const query = conversation ? `?conversationId=${encodeURIComponent(conversation)}` : ''
          const response = await http.get<SessionUsage>(
            `/projects/${encodeURIComponent(project)}/chat-usage${query}`,
            { signal: controller.signal },
          )
          if (!controller.signal.aborted) {
            data.value = response.data
            loading.value = false
            failed.value = false
          }
        } catch (_error) {
          if (!controller.signal.aborted) {
            loading.value = false
            failed.value = true
          }
        } finally {
          pending = false
        }
      }

      void load()
      const timer = setInterval(() => void load(), REFRESH_INTERVAL_MS)
      onCleanup(() => {
        controller.abort()
        clearInterval(timer)
      })
    },
    { immediate: true },
  )

  return {
    data,
    loading,
    failed,
    refresh: (): void => {
      revision.value++
    },
  }
}

/**
 * Consistent session and allowance rows for the context tooltip and modal.
 *
 * @param props - See {@link ContextSessionUsageProps}.
 * @returns The rendered rows.
 */
export const ContextSessionUsage = defineComponent({
  name: 'ContextSessionUsage',
  props: {
    data: { type: [Object, null] as PropType<SessionUsage | null>, required: true },
    loading: { type: Boolean, required: true },
    failed: { type: Boolean, required: true },
    layout: {
      type: String as PropType<'stack' | 'grid'>,
      required: false,
      default: 'stack',
    },
  },
  setup(props) {
    const cm = getClassMap()
    const { t } = useTranslation()

    return (): VNodeChild => {
      const data = props.data
      const available = data !== null && !props.failed
      const percent = data?.allowancePercent
      const remaining =
        typeof percent === 'number' && Number.isFinite(percent)
          ? Math.max(0, Math.min(100, 100 - percent))
          : null
      const unknown = t('ide.chat.context.unavailable', undefined, { defaultValue: 'Unavailable' })
      const pending = t('ide.chat.context.loading', undefined, { defaultValue: 'Loading…' })

      let allowanceNote = ''
      if (props.failed) {
        allowanceNote += t('ide.chat.context.usageError', undefined, {
          defaultValue: 'Usage could not be refreshed. Open details to retry.',
        })
      } else if (available) {
        allowanceNote += t('ide.chat.context.ownerAllowance', undefined, {
          defaultValue: 'Shared across the project owner’s projects.',
        })
      }
      if (available && data?.allowanceWindow) {
        allowanceNote += ' '
        allowanceNote +=
          data.allowanceWindow === 'billing-period'
            ? t('ide.chat.context.monthly', undefined, { defaultValue: 'Monthly allowance.' })
            : t('ide.chat.context.daily', undefined, { defaultValue: 'Daily allowance.' })
      }
      if (
        available &&
        remaining !== null &&
        typeof data?.allowanceResetAt === 'number' &&
        Number.isFinite(data.allowanceResetAt)
      ) {
        allowanceNote += ' '
        allowanceNote += t(
          'ide.chat.context.resets',
          {
            at: new Date(data.allowanceResetAt).toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            }),
          },
          { defaultValue: 'Resets {{at}}.' },
        )
      }

      return h(
        'div',
        {
          class: props.layout === 'grid' ? undefined : cm.flex({ direction: 'col', gap: 'sm' }),
          style:
            props.layout === 'grid'
              ? {
                  display: 'grid',
                  'grid-template-columns': 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: '12px',
                }
              : undefined,
          'aria-live': 'polite',
        },
        [
          h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '2px' } }, [
            h('div', { class: cm.flex({ justify: 'between', gap: 'md', align: 'baseline' }) }, [
              h('span', { class: cm.cn(cm.textMuted, cm.textSize('xs')) }, [
                t('ide.chat.context.session', undefined, { defaultValue: 'Current session' }),
              ]),
              h(
                'strong',
                {
                  class: cm.textSize('xs'),
                  style: { 'font-variant-numeric': 'tabular-nums', 'font-weight': '600' },
                },
                [
                  available
                    ? t(
                        'ide.chat.context.sessionTotal',
                        {
                          tokens: formatTokenTotal(totalPromptTokens(data) + data.outputTokens),
                        },
                        { defaultValue: '{{tokens}} tokens' },
                      )
                    : props.loading
                      ? pending
                      : unknown,
                ],
              ),
            ]),
            available
              ? h(
                  'div',
                  {
                    class: cm.cn(cm.textMuted, cm.textSize('xs')),
                    style: { opacity: '0.85', 'font-variant-numeric': 'tabular-nums' },
                  },
                  [
                    t(
                      'ide.chat.context.sessionDetail',
                      {
                        input: formatTokenTotal(totalPromptTokens(data)),
                        output: formatTokenTotal(data.outputTokens),
                      },
                      { defaultValue: '{{input}} input (incl. cache) · {{output}} output' },
                    ),
                    ...(data.streaming
                      ? [' · ', t('ide.chat.context.live', undefined, { defaultValue: 'Live' })]
                      : []),
                  ],
                )
              : null,
          ]),
          h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '4px' } }, [
            h('div', { class: cm.flex({ justify: 'between', gap: 'md', align: 'baseline' }) }, [
              h('span', { class: cm.cn(cm.textMuted, cm.textSize('xs')) }, [
                t('ide.chat.context.allowance', undefined, {
                  defaultValue: 'Overall AI allowance',
                }),
              ]),
              h(
                'strong',
                {
                  class: cm.cn(
                    cm.textSize('xs'),
                    available && remaining !== null && remaining <= 10 ? cm.textError : undefined,
                  ),
                  style: { 'font-variant-numeric': 'tabular-nums', 'font-weight': '600' },
                },
                [
                  !available
                    ? props.loading
                      ? pending
                      : unknown
                    : remaining !== null
                      ? t(
                          'ide.chat.context.remainingPercent',
                          { percent: remaining },
                          { defaultValue: '~{{percent}}% remaining' },
                        )
                      : percent === null
                        ? t('ide.chat.context.unmetered', undefined, { defaultValue: 'Unmetered' })
                        : unknown,
                ],
              ),
            ]),
            available && remaining !== null
              ? h(
                  'div',
                  {
                    'aria-hidden': 'true',
                    style: {
                      height: '4px',
                      'border-radius': '9999px',
                      overflow: 'hidden',
                      background: 'rgba(128,128,128,0.16)',
                    },
                  },
                  [
                    h('div', {
                      class: cm.progressColor(allowanceRemainingTone(remaining)),
                      style: {
                        width: `${remaining}%`,
                        height: '100%',
                        'border-radius': '9999px',
                        transition: 'width 200ms ease',
                      },
                    }),
                  ],
                )
              : null,
            h(
              'div',
              {
                class: cm.cn(cm.textMuted, cm.textSize('xs')),
                style: { opacity: '0.85', 'line-height': '1.4' },
              },
              [allowanceNote],
            ),
          ]),
        ],
      )
    }
  },
})

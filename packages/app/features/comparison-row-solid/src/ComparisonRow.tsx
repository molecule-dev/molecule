/**
 * Solid period-over-period stat comparison row — current value, optional
 * previous value, and a coloured delta% chip.
 *
 * Solid counterpart of `@molecule/app-comparison-row-react`'s `ComparisonRow` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import type { ColorVariant } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { ComparisonRowProps } from './types.js'

const ARROW = (n: number): string => (n > 0 ? '▲' : n < 0 ? '▼' : '–')

/**
 * The semantic tone colouring the delta: the theme's success green for a
 * rise, its error red for a fall, its secondary grey for no change.
 */
const TONE = (n: number): ColorVariant => (n > 0 ? 'success' : n < 0 ? 'error' : 'secondary')

/**
 * Period-over-period stat comparison row — current value, optional previous
 * value, and a coloured delta% chip. Used in dashboards, report summaries,
 * finance overviews.
 *
 * @param props - Component props (see {@link ComparisonRowProps}).
 * @returns The rendered comparison row.
 */
export const ComparisonRow: Component<ComparisonRowProps> = (props) => {
  const cm = getClassMap()
  const hasDelta = (): boolean => props.deltaPct !== undefined && Number.isFinite(props.deltaPct)

  return (
    <div
      class={cm.cn(cm.flex({ align: 'baseline', justify: 'between', gap: 'md' }), props.className)}
    >
      <ResolveNode node={props.label}>
        {(label, hasLabelNode) => (
          <ResolveNode node={props.periodLabel}>
            {(periodLabel, hasPeriodLabel) => (
              <Show when={hasLabelNode() || hasPeriodLabel()}>
                <div class={cm.stack(0)}>
                  <Show when={hasLabelNode()}>
                    <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                      {label()}
                    </span>
                  </Show>
                  <Show when={hasPeriodLabel()}>
                    <span class={cm.textSize('xs')}>{periodLabel()}</span>
                  </Show>
                </div>
              </Show>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
      <ResolveNode node={props.current}>
        {(current, hasCurrentNode) => (
          <ResolveNode node={props.previous}>
            {(previous, hasPrevious) => (
              <Show when={hasCurrentNode() || hasPrevious() || hasDelta()}>
                <div class={cm.flex({ align: 'baseline', gap: 'sm' })}>
                  <Show when={hasCurrentNode()}>
                    <span class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>{current()}</span>
                  </Show>
                  <Show when={hasPrevious()}>
                    <span
                      class={cm.cn(cm.textSize('xs'))}
                      style={{ 'text-decoration': 'line-through', opacity: 0.6 }}
                    >
                      {previous()}
                    </span>
                  </Show>
                  <Show when={hasDelta()}>
                    <span
                      class={cm.cn(
                        cm.textSize('xs'),
                        cm.fontWeight('semibold'),
                        cm.textTone(TONE(props.deltaPct!)),
                      )}
                    >
                      {props.formatDelta ? (
                        props.formatDelta(props.deltaPct!)
                      ) : (
                        <>
                          {ARROW(props.deltaPct!)} {Math.abs(props.deltaPct!).toFixed(1)}%
                        </>
                      )}
                    </span>
                  </Show>
                </div>
              </Show>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
      {props.children}
    </div>
  )
}

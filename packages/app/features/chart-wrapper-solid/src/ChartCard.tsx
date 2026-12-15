import { type Component, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-solid'

import type {
  ChartCardActionsProps,
  ChartCardBodyProps,
  ChartCardDescriptionProps,
  ChartCardFooterProps,
  ChartCardHeaderProps,
  ChartCardProps,
  ChartCardSummaryProps,
  ChartCardTitleProps,
} from './types.js'

/**
 * Composable header row inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardHeaderProps}).
 * @returns The rendered header element.
 */
export const ChartCardHeader: Component<ChartCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/**
 * Composable title heading inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardTitleProps}).
 * @returns The rendered heading element.
 */
export const ChartCardTitle: Component<ChartCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/**
 * Composable supporting description inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export const ChartCardDescription: Component<ChartCardDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/**
 * Composable right-aligned actions container inside a {@link ChartCardHeader}.
 *
 * @param props - Component props (see {@link ChartCardActionsProps}).
 * @returns The rendered actions row.
 */
export const ChartCardActions: Component<ChartCardActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Composable KPI summary strip inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardSummaryProps}).
 * @returns The rendered summary row.
 */
export const ChartCardSummary: Component<ChartCardSummaryProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Composable chart plot container inside a {@link ChartCard}, preserving a minimum height.
 *
 * @param props - Component props (see {@link ChartCardBodyProps}).
 * @returns The rendered body container.
 */
export const ChartCardBody: Component<ChartCardBodyProps> = (props) => {
  const cm = getClassMap()
  const minHeight = (): number => props.minChartHeight ?? 240
  return (
    <div
      class={props.className ? cm.cn(props.className) : undefined}
      style={{ 'min-height': `${minHeight()}px` }}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Composable footer container inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardFooterProps}).
 * @returns The rendered footer container.
 */
export const ChartCardFooter: Component<ChartCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={props.className ? cm.cn(props.className) : undefined} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Uniform chrome around a chart rendering — header + actions + optional
 * summary strip + chart body + optional footer.
 *
 * The chart library itself comes from the `@molecule/app-charts` bond; this
 * package only provides the surrounding container.
 *
 * This is the Solid counterpart of `@molecule/app-chart-wrapper-react`: the
 * same props (React names), the same ClassMap tokens, and the same DOM for the
 * same input.
 *
 * @param props - Component props (see {@link ChartCardProps}).
 * @returns The rendered chart card.
 */
export const ChartCard: Component<ChartCardProps> = (props) => {
  const cm = getClassMap()
  const minHeight = (): number => props.minChartHeight ?? 240

  return (
    <ResolveNode node={props.title}>
      {(title, hasTitle) => (
        <ResolveNode node={props.description}>
          {(description, hasDescription) => (
            <ResolveNode node={props.actions}>
              {(actions, hasActions) => (
                <ResolveNode node={props.summary}>
                  {(summary, hasSummary) => (
                    <ResolveNode node={props.footer}>
                      {(footer, hasFooter) => {
                        const hasHeader = (): boolean =>
                          hasTitle() || hasDescription() || hasActions()
                        const hasLegacyChrome = (): boolean =>
                          hasHeader() ||
                          hasSummary() ||
                          hasFooter() ||
                          props.minChartHeight !== undefined
                        return (
                          <Card className={props.className} data-mol-id={props.dataMolId}>
                            <div class={cm.stack(4)}>
                              <Show when={hasHeader()}>
                                <header
                                  class={cm.flex({
                                    justify: 'between',
                                    align: 'start',
                                    gap: 'sm',
                                  })}
                                >
                                  <div class={cm.stack(1)}>
                                    <Show when={hasTitle()}>
                                      <h3
                                        class={cm.cn(
                                          cm.textSize('base'),
                                          cm.fontWeight('semibold'),
                                        )}
                                      >
                                        {title()}
                                      </h3>
                                    </Show>
                                    <Show when={hasDescription()}>
                                      <p class={cm.textSize('sm')}>{description()}</p>
                                    </Show>
                                  </div>
                                  <Show when={hasActions()}>
                                    <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                      {actions()}
                                    </div>
                                  </Show>
                                </header>
                              </Show>
                              <Show when={hasSummary()}>
                                <div
                                  class={cm.flex({
                                    align: 'center',
                                    gap: 'md',
                                    wrap: 'wrap',
                                  })}
                                >
                                  {summary()}
                                </div>
                              </Show>
                              <Show when={hasLegacyChrome()} fallback={props.children}>
                                <div style={{ 'min-height': `${minHeight()}px` }}>
                                  {props.children}
                                </div>
                              </Show>
                              <Show when={hasFooter()}>
                                <div>{footer()}</div>
                              </Show>
                            </div>
                          </Card>
                        )
                      }}
                    </ResolveNode>
                  )}
                </ResolveNode>
              )}
            </ResolveNode>
          )}
        </ResolveNode>
      )}
    </ResolveNode>
  )
}

/**
 * Solid single KPI / metric display card — the counterpart of
 * `@molecule/app-kpi-card-react`'s `KpiCard`: the same props (React names), the
 * same ClassMap tokens, and the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'

import { rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-solid'

import {
  KpiCardFooter,
  KpiCardHeader,
  KpiCardHeading,
  KpiCardSubtitle,
  KpiCardTitle,
  KpiCardValue,
} from './KpiCardParts.jsx'
import type { KpiCardProps } from './types.js'

/**
 * Single KPI / metric display card.
 *
 * Layout: `[icon? title  action?] [value] [trend? / subtitle?]`.
 * Apps use this for dashboard metrics, report summaries, and admin
 * overviews.
 *
 * @param props - Component props (see {@link KpiCardProps}).
 * @returns The rendered KPI card.
 */
export const KpiCard: Component<KpiCardProps> = (props) => {
  const cm = getClassMap()
  const accentSide = (): string => props.accentSide ?? 'none'
  const accent = (): string => props.accentColor ?? cm.kpiCardAccentColor
  const accentClass = (): string =>
    accentSide() === 'left'
      ? cm.cn(cm.kpiCardAccentLeft, accent())
      : accentSide() === 'top'
        ? cm.cn(cm.kpiCardAccentTop, accent())
        : ''
  const liftClass = (): string => (props.hoverLift ? cm.kpiCardHoverLift : '')
  const children = resolveNode(() => props.children)
  const title = resolveNode(() => props.title)
  const value = resolveNode(() => props.value)
  const icon = resolveNode(() => props.icon)
  const action = resolveNode(() => props.action)
  const trend = resolveNode(() => props.trend)
  const subtitle = resolveNode(() => props.subtitle)
  const showLegacy = (): boolean =>
    !rendersNode(children()) ||
    [title, value, icon, action, trend, subtitle].some((node) => rendersNode(node()))

  return (
    <Card
      className={cm.cn(accentClass(), liftClass(), props.className)}
      data-mol-id={props.dataMolId}
    >
      <Show when={showLegacy()}>
        <Dynamic component="div" class={cm.stack(3)}>
          <KpiCardHeader>
            <KpiCardHeading>
              {icon()}
              <KpiCardTitle upperLabel={props.upperLabel}>{title()}</KpiCardTitle>
            </KpiCardHeading>
            {action()}
          </KpiCardHeader>
          <KpiCardValue emphasizeValue={props.emphasizeValue}>{value()}</KpiCardValue>
          <Show when={rendersNode(trend()) || rendersNode(subtitle())}>
            <KpiCardFooter>
              {trend()}
              <Show when={rendersNode(subtitle())}>
                <KpiCardSubtitle>{subtitle()}</KpiCardSubtitle>
              </Show>
            </KpiCardFooter>
          </Show>
        </Dynamic>
      </Show>
      {children()}
    </Card>
  )
}

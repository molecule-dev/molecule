/**
 * Solid Card wrapping a DefinitionList — the counterpart of
 * `@molecule/app-info-display-react`'s `InfoCard`: the same props (React names),
 * the same ClassMap tokens, and the same DOM for the same input.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-solid'

import { DefinitionList } from './DefinitionList.jsx'
import type {
  InfoCardActionsProps,
  InfoCardBodyProps,
  InfoCardHeaderProps,
  InfoCardProps,
  InfoCardTitleProps,
} from './types.js'

/**
 * Card wrapping a `<DefinitionList>` of metadata fields.
 *
 * Used all over CRM/helpdesk/finance detail pages (CompanyInfoCard,
 * DealInfoCard, TicketDetailsCard, TransactionDetailsCard) — same shape
 * everywhere, only the fields differ.
 *
 * @param props - Component props (see {@link InfoCardProps}).
 * @returns The rendered info card.
 */
export const InfoCard: Component<InfoCardProps> = (props) => {
  const cm = getClassMap()
  const columns = (): 1 | 2 | 3 => props.columns ?? 1
  const title = resolveNode(() => props.title)
  const icon = resolveNode(() => props.icon)
  const actions = resolveNode(() => props.actions)
  const content = resolveNode(() => props.children)
  const showList = (): boolean => props.fields != null || !rendersNode(content())

  return (
    <Card className={cm.cn(props.className)} data-mol-id={props.dataMolId}>
      {(showList() || rendersNode(title()) || rendersNode(icon()) || rendersNode(actions())) && (
        <div class={cm.stack(3)}>
          <header class={cm.flex({ justify: 'between', align: 'center', gap: 'sm' })}>
            <div class={cm.flex({ align: 'center', gap: 'sm' })}>
              {icon()}
              {(showList() || rendersNode(title())) && <InfoCardTitle>{title()}</InfoCardTitle>}
            </div>
            {actions()}
          </header>
          {showList() && <DefinitionList fields={props.fields} columns={columns()} />}
        </div>
      )}
      {content()}
    </Card>
  )
}

/**
 * Heading and actions row for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered header region.
 */
export const InfoCardHeader: Component<InfoCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/**
 * Card heading for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered h3 region.
 */
export const InfoCardTitle: Component<InfoCardTitleProps> = (props) => {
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
 * Action controls for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered div region.
 */
export const InfoCardActions: Component<InfoCardActionsProps> = (props) => {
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
 * Stacked card content for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered div region.
 */
export const InfoCardBody: Component<InfoCardBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.stack(3), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

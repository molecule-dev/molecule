import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { type DefinitionField, DefinitionList } from './DefinitionList.js'

/** Props for {@link InfoCard}. */
export interface InfoCardProps {
  /** Card heading. */
  title?: ReactNode
  /** Optional leading icon. */
  icon?: ReactNode
  /** Optional right-side header actions (edit button, overflow menu). */
  actions?: ReactNode
  /** Structured fields to display. */
  fields?: DefinitionField[]
  /** Content following the legacy card content. */
  children?: ReactNode
  /** Grid column count — `1` stacks labels above values, `2+` puts labels beside values. */
  columns?: 1 | 2 | 3
  /** Extra classes on the outer Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link InfoCardHeader}. */
export interface InfoCardHeaderProps {
  /** Heading and actions row. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string
}

/** Props for {@link InfoCardTitle}. */
export interface InfoCardTitleProps {
  /** Card heading. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string
}

/** Props for {@link InfoCardActions}. */
export interface InfoCardActionsProps {
  /** Action controls. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string
}

/** Props for {@link InfoCardBody}. */
export interface InfoCardBodyProps {
  /** Stacked card content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string
}

/**
 * Card wrapping a `<DefinitionList>` of metadata fields.
 *
 * Used all over CRM/helpdesk/finance detail pages (CompanyInfoCard,
 * DealInfoCard, TicketDetailsCard, TransactionDetailsCard) — same shape
 * everywhere, only the fields differ.
 * @param props - Component props (see {@link InfoCardProps}).
 */
export function InfoCard({
  title: titleProp,
  icon: iconProp,
  actions: actionsProp,
  fields,
  children,
  columns = 1,
  className,
  dataMolId,
}: InfoCardProps): JSX.Element {
  const cm = getClassMap()
  const title = slot(titleProp)
  const icon = slot(iconProp)
  const actions = slot(actionsProp)
  const showList = fields != null || slot(children) === undefined
  return (
    <Card className={cm.cn(className)} data-mol-id={dataMolId}>
      {(showList || title !== undefined || icon !== undefined || actions !== undefined) && (
        <Box as="div" className={cm.stack(3)}>
          <Box as="header" className={cm.flex({ justify: 'between', align: 'center', gap: 'sm' })}>
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
              {icon}
              {(showList || title !== undefined) && <InfoCardTitle>{title}</InfoCardTitle>}
            </Box>
            {actions}
          </Box>
          {showList && <DefinitionList fields={fields} columns={columns} />}
        </Box>
      )}
      {children}
    </Card>
  )
}

/**
 * Heading and actions row for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered header region.
 */
export function InfoCardHeader({
  children,
  className,
  dataMolId,
}: InfoCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Card heading for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered h3 region.
 */
export function InfoCardTitle({ children, className, dataMolId }: InfoCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Action controls for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered div region.
 */
export function InfoCardActions({
  children,
  className,
  dataMolId,
}: InfoCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Stacked card content for a composed InfoCard.
 * @param props - Content and root attributes.
 * @returns The rendered div region.
 */
export function InfoCardBody({ children, className, dataMolId }: InfoCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(3), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

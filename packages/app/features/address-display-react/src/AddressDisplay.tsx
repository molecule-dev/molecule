import type { ReactElement, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Anchor, Box, Text } from '@molecule/app-ui-react/elements'

/** Structured postal address with optional individual fields. */
export interface Address {
  /** First line — street + number. */
  line1?: string
  /** Second line — apartment, suite, unit. */
  line2?: string
  /** City. */
  city?: string
  /** State / province / region. */
  state?: string
  /** ZIP / postal code. */
  postalCode?: string
  /** Country. */
  country?: string
}

/** Props for {@link AddressDisplay}. */
export interface AddressDisplayProps {
  /** Address fields. */
  address?: Address
  /** Optional name / label preceding the address. */
  name?: ReactNode
  /** Optional phone number rendered under the address. */
  phone?: string
  /** Optional `<Icon>` / avatar leading slot. */
  leading?: ReactNode
  /** Optional right-side actions. */
  actions?: ReactNode
  /** Format as a single line instead of multi-line. */
  inline?: boolean
  /** Composable child content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link AddressDisplayLeading}. */
export interface AddressDisplayLeadingProps {
  /** Leading icon / avatar content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AddressDisplayBody}. */
export interface AddressDisplayBodyProps {
  /** Body content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AddressDisplayName}. */
export interface AddressDisplayNameProps {
  /** Name / label content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AddressDisplayLines}. */
export interface AddressDisplayLinesProps {
  /** Address lines content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AddressDisplayActions}. */
export interface AddressDisplayActionsProps {
  /** Actions content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/**
 * Leading icon / avatar container for a composed {@link AddressDisplay}.
 * @param props - Component props (see {@link AddressDisplayLeadingProps}).
 */
export function AddressDisplayLeading({
  children,
  className,
  dataMolId,
}: AddressDisplayLeadingProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Content column for a composed {@link AddressDisplay}.
 * @param props - Component props (see {@link AddressDisplayBodyProps}).
 */
export function AddressDisplayBody({
  children,
  className,
  dataMolId,
}: AddressDisplayBodyProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(1 as const), cm.textSize('sm'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Name / label span for a composed {@link AddressDisplay}.
 * @param props - Component props (see {@link AddressDisplayNameProps}).
 */
export function AddressDisplayName({
  children,
  className,
  dataMolId,
}: AddressDisplayNameProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.fontWeight('semibold'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Address lines container (`<address>`) for a composed {@link AddressDisplay}.
 * @param props - Component props (see {@link AddressDisplayLinesProps}).
 */
export function AddressDisplayLines({
  children,
  className,
  dataMolId,
}: AddressDisplayLinesProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="address"
      className={cm.cn(cm.stack(0), className)}
      webStyle={{ fontStyle: 'normal' }}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Trailing actions container for a composed {@link AddressDisplay}.
 * @param props - Component props (see {@link AddressDisplayActionsProps}).
 */
export function AddressDisplayActions({
  children,
  className,
  dataMolId,
}: AddressDisplayActionsProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Converts an Address object into an ordered array of non-empty display lines.
 * @param a
 */
function joinAddress(a: Address): string[] {
  const lines: string[] = []
  if (a.line1) lines.push(a.line1)
  if (a.line2) lines.push(a.line2)
  const cityState = [a.city, a.state].filter(Boolean).join(', ')
  const cityLine = [cityState, a.postalCode].filter(Boolean).join(' ')
  if (cityLine) lines.push(cityLine)
  if (a.country) lines.push(a.country)
  return lines
}

/**
 * Formatted multi-line address display with optional name, phone,
 * leading slot, and right-side actions. Set `inline` to render all
 * fields on a single line (e.g., in a table cell). Compose freely with
 * `children` and the `AddressDisplay*` sub-components, or pass legacy props.
 * @param props - Component props (see {@link AddressDisplayProps}).
 */
export function AddressDisplay({
  address,
  name: nameProp,
  phone,
  leading,
  actions,
  inline,
  children,
  className,
}: AddressDisplayProps): ReactElement {
  const name = slot(nameProp)
  const cm = getClassMap()
  const lines = address ? joinAddress(address) : []
  const hasBody = address !== undefined || name !== undefined || Boolean(phone)
  const body = inline ? (
    <Text as="span">{lines.join(', ')}</Text>
  ) : (
    <Box as="address" webStyle={{ fontStyle: 'normal' }}>
      {lines.map((l, i) => (
        <Text as="span" key={i} webStyle={{ display: 'block' }}>
          {l}
        </Text>
      ))}
    </Box>
  )
  return (
    <Box as="div" className={cm.cn(cm.flex({ align: 'start', gap: 'sm' }), className)}>
      {leading}
      {hasBody && (
        <Box as="div" className={cm.cn(cm.flex1, cm.stack(1 as const), cm.textSize('sm'))}>
          {name && (
            <Box as="span" className={cm.fontWeight('semibold')}>
              {name}
            </Box>
          )}
          {address && body}
          {phone && (
            <Anchor href={`tel:${phone}`} className={cm.link}>
              {phone}
            </Anchor>
          )}
        </Box>
      )}
      {actions}
      {children}
    </Box>
  )
}

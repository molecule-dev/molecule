/**
 * Solid formatted multi-line address display.
 *
 * Solid counterpart of `@molecule/app-address-display-react`'s
 * `AddressDisplay` — the same props (React names), the same ClassMap tokens,
 * and the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  Address,
  AddressDisplayActionsProps,
  AddressDisplayBodyProps,
  AddressDisplayLeadingProps,
  AddressDisplayLinesProps,
  AddressDisplayNameProps,
  AddressDisplayProps,
} from './types.js'

/**
 * Leading icon / avatar container for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayLeadingProps}).
 * @returns The rendered leading container.
 */
export const AddressDisplayLeading: Component<AddressDisplayLeadingProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.shrink0, props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Content column for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayBodyProps}).
 * @returns The rendered body column.
 */
export const AddressDisplayBody: Component<AddressDisplayBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex1, cm.stack(1), cm.textSize('sm'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Name / label span for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayNameProps}).
 * @returns The rendered name span.
 */
export const AddressDisplayName: Component<AddressDisplayNameProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.fontWeight('semibold'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/**
 * Address lines container (`<address>`) for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayLinesProps}).
 * @returns The rendered address lines container.
 */
export const AddressDisplayLines: Component<AddressDisplayLinesProps> = (props) => {
  const cm = getClassMap()
  return (
    <address
      class={cm.cn(cm.stack(0), props.className)}
      style={{ 'font-style': 'normal' }}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </address>
  )
}

/**
 * Trailing actions container for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayActionsProps}).
 * @returns The rendered actions container.
 */
export const AddressDisplayActions: Component<AddressDisplayActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.shrink0, props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Converts an Address object into an ordered array of non-empty display lines.
 * @param a
 * @returns The non-empty display lines, in postal order.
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
 * Formatted multi-line address display with optional name, phone, leading
 * slot, and right-side actions. Set `inline` to render all fields on a single
 * line (e.g., in a table cell). Compose freely with `children` and the
 * `AddressDisplay*` sub-components, or pass legacy props.
 *
 * This is the Solid counterpart of `@molecule/app-address-display-react`:
 * the same props, the same ClassMap tokens, and the same DOM for the same
 * input.
 *
 * @param props - Component props (see {@link AddressDisplayProps}).
 * @returns The rendered address display.
 */
export const AddressDisplay: Component<AddressDisplayProps> = (props) => {
  const cm = getClassMap()
  const lines = (): string[] => (props.address ? joinAddress(props.address) : [])
  return (
    <div class={cm.cn(cm.flex({ align: 'start', gap: 'sm' }), props.className)}>
      {props.leading}
      <ResolveNode node={props.name}>
        {(name, hasName) => (
          <Show when={props.address !== undefined || hasName() || Boolean(props.phone)}>
            <div class={cm.cn(cm.flex1, cm.stack(1), cm.textSize('sm'))}>
              <Show when={hasName()}>
                <span class={cm.fontWeight('semibold')}>{name()}</span>
              </Show>
              <Show when={props.address !== undefined}>
                {props.inline ? (
                  <span>{lines().join(', ')}</span>
                ) : (
                  <address style={{ 'font-style': 'normal' }}>
                    {lines().map((line) => (
                      <span style={{ display: 'block' }}>{line}</span>
                    ))}
                  </address>
                )}
              </Show>
              {props.phone && (
                <a href={`tel:${props.phone}`} class={cm.link}>
                  {props.phone}
                </a>
              )}
            </div>
          </Show>
        )}
      </ResolveNode>
      {props.actions}
      {props.children}
    </div>
  )
}

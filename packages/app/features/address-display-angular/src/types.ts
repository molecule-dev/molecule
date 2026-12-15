/**
 * Types of `@molecule/app-address-display-angular` — the Angular counterpart
 * of `@molecule/app-address-display-react`, same props and DOM.
 *
 * @module
 */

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

/**
 * Props accepted by {@link AddressDisplay} — the same props
 * `@molecule/app-address-display-react` accepts. Node props (`name`,
 * `leading`, `actions`) are projected content in Angular (an input cannot
 * carry a node), so they are typed `unknown`: pass them in the host template,
 * not as values.
 */
export interface AddressDisplayProps {
  /** Address fields. */
  address?: Address
  /** Optional name / label preceding the address, projected as `[slot=name]` content. */
  name?: unknown
  /** Optional phone number rendered under the address. */
  phone?: string
  /** Optional `<Icon>` / avatar leading slot, projected as `[slot=leading]` content. */
  leading?: unknown
  /** Optional right-side actions, projected as `[slot=actions]` content. */
  actions?: unknown
  /** Format as a single line instead of multi-line. */
  inline?: boolean
  /** Composable child content, projected as default `<ng-content>`. */
  children?: unknown
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link AddressDisplayLeading}. */
export interface AddressDisplayLeadingProps {
  /** Leading icon / avatar content, projected as default `<ng-content>`. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by {@link AddressDisplayBody}. */
export interface AddressDisplayBodyProps {
  /** Body content, projected as default `<ng-content>`. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by {@link AddressDisplayName}. */
export interface AddressDisplayNameProps {
  /** Name / label content, projected as default `<ng-content>`. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by {@link AddressDisplayLines}. */
export interface AddressDisplayLinesProps {
  /** Address lines content, projected as default `<ng-content>`. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by {@link AddressDisplayActions}. */
export interface AddressDisplayActionsProps {
  /** Actions content, projected as default `<ng-content>`. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

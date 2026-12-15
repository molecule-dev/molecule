/**
 * Solid vendor / seller / agent profile card.
 *
 * Solid counterpart of `@molecule/app-vendor-card-react`'s `VendorCard` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Avatar, Card } from '@molecule/app-ui-solid'

import type {
  VendorCardActionsProps,
  VendorCardBodyProps,
  VendorCardDescriptionProps,
  VendorCardHeaderProps,
  VendorCardMetaProps,
  VendorCardProps,
  VendorCardTitleProps,
} from './types.js'

/** Main flexible body column of a vendor card. */
export const VendorCardBody: Component<VendorCardBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.flex1, cm.stack(2), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/** Semantic header grouping the vendor title and description. */
export const VendorCardHeader: Component<VendorCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header class={cm.cn(cm.stack(0), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </header>
  )
}

/** Vendor name heading inside {@link VendorCardHeader}. */
export const VendorCardTitle: Component<VendorCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/** Vendor tagline or short description inside {@link VendorCardHeader}. */
export const VendorCardDescription: Component<VendorCardDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/** Wrapping metadata row for ratings, tenure, and badges. */
export const VendorCardMeta: Component<VendorCardMetaProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Action row for follow, message, or shop controls. */
export const VendorCardActions: Component<VendorCardActionsProps> = (props) => {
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
 * Vendor / seller / agent profile card. Used in marketplaces, agent
 * directories, multi-tenant catalogs.
 *
 * Composes `Card` + `Avatar` from `@molecule/app-ui-solid`. `onClick` makes
 * the whole card clickable but adds no keyboard handler or role — put primary
 * navigation in `actions` buttons for accessibility. `rating` renders a
 * single ★ plus the number (`toFixed(1)`), not a five-star row;
 * `reviewCount` renders only when `rating` is also set. When `name` is not a
 * plain string the Avatar alt falls back to hardcoded 'Vendor'.
 *
 * @param props - Component props (see {@link VendorCardProps}).
 * @returns The rendered vendor card.
 */
export const VendorCard: Component<VendorCardProps> = (props) => {
  const cm = getClassMap()
  const content = resolveNode(() => props.children)
  const nameNode = resolveNode(() => props.name)
  const descriptionNode = resolveNode(() => props.description)
  const memberSinceNode = resolveNode(() => props.memberSince)
  const badgesNode = resolveNode(() => props.badges)
  const actionsNode = resolveNode(() => props.actions)
  const displayName = (): string => {
    const resolved = nameNode()
    return typeof resolved === 'string' ? resolved : 'Vendor'
  }
  const hasLegacy = (): boolean =>
    rendersNode(nameNode()) ||
    rendersNode(descriptionNode()) ||
    props.logoSrc !== undefined ||
    props.rating !== undefined ||
    props.reviewCount !== undefined ||
    rendersNode(memberSinceNode()) ||
    rendersNode(badgesNode()) ||
    rendersNode(actionsNode())
  const showLegacy = (): boolean => !rendersNode(content()) || hasLegacy()
  return (
    <Card className={props.className} onClick={props.onClick}>
      {showLegacy() && (
        <div class={cm.flex({ align: 'start', gap: 'md' })}>
          <Avatar src={props.logoSrc} alt={displayName()} name={displayName()} size="lg" />
          <div class={cm.cn(cm.flex1, cm.stack(2))}>
            <header>
              <h3 class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>{nameNode()}</h3>
              {/* React's `{description && …}`: a falsy description renders nothing. */}
              <PresentWhileNode node={descriptionNode()}>
                {(description) => <p class={cm.textSize('sm')}>{description()}</p>}
              </PresentWhileNode>
            </header>
            <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              {/* React's `rating !== undefined`: a zero rating still renders. */}
              {props.rating !== undefined && (
                <span class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.textSize('sm'))}>
                  <span aria-hidden="true">★</span>
                  <span class={cm.fontWeight('semibold')}>{props.rating.toFixed(1)}</span>
                  {props.reviewCount !== undefined && <span>{`(${props.reviewCount})`}</span>}
                </span>
              )}
              <PresentWhileNode node={memberSinceNode()}>
                {(memberSince) => <span class={cm.textSize('xs')}>· {memberSince()}</span>}
              </PresentWhileNode>
              {badgesNode()}
            </div>
            {/* React's `{actions && …}`: a falsy actions row renders nothing. */}
            <PresentWhileNode node={actionsNode()}>
              {(actions) => <div class={cm.flex({ align: 'center', gap: 'sm' })}>{actions()}</div>}
            </PresentWhileNode>
          </div>
        </div>
      )}
      {content()}
    </Card>
  )
}

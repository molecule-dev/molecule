import type { Component } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  ListingCardBodyProps,
  ListingCardMetaProps,
  ListingCardPriceProps,
  ListingCardSubtitleProps,
  ListingCardTitleProps,
} from './types.js'

/**
 * Title heading region of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardTitleProps}).
 * @returns The rendered title heading.
 */
export const ListingCardTitle: Component<ListingCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h3>
  )
}

/**
 * Secondary subtitle line of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardSubtitleProps}).
 * @returns The rendered subtitle line.
 */
export const ListingCardSubtitle: Component<ListingCardSubtitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Price or primary metric line of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardPriceProps}).
 * @returns The rendered price line.
 */
export const ListingCardPrice: Component<ListingCardPriceProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </p>
  )
}

/**
 * Metadata row of a {@link ListingCardBody} (ratings, availability, badges).
 *
 * @param props - Component props (see {@link ListingCardMetaProps}).
 * @returns The rendered metadata row.
 */
export const ListingCardMeta: Component<ListingCardMetaProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Body of a `<ListingCard>` — title / subtitle / price / meta rows stacked, or
 * composed directly with `children` and {@link ListingCardTitle} /
 * {@link ListingCardSubtitle} / {@link ListingCardPrice} /
 * {@link ListingCardMeta}. Every optional row renders only when its prop
 * carries something, exactly as React's `{node && …}` conditions do.
 *
 * This is the Solid counterpart of `@molecule/app-listing-card-react`'s
 * `ListingCardBody`: the same props (React names), the same ClassMap tokens
 * and the same DOM for the same input.
 *
 * @param props - Component props (see {@link ListingCardBodyProps}).
 * @returns The rendered card body.
 */
export const ListingCardBody: Component<ListingCardBodyProps> = (props) => {
  const cm = getClassMap()
  const content = resolveNode(() => props.children)
  const titleNode = resolveNode(() => props.title)
  const hasChildren = (): boolean => rendersNode(content())
  const hasTitle = (): boolean => rendersNode(titleNode())
  const showTitle = (): boolean => !hasChildren() || hasTitle()

  return (
    <div class={cm.cn(cm.stack(1), cm.sp('p', 3), props.className)}>
      {showTitle() && (
        <h3 class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>{titleNode()}</h3>
      )}
      <PresentWhileNode node={props.subtitle}>
        {(subtitle) => <p class={cm.textSize('sm')}>{subtitle()}</p>}
      </PresentWhileNode>
      <PresentWhileNode node={props.price}>
        {(price) => <p class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>{price()}</p>}
      </PresentWhileNode>
      <PresentWhileNode node={props.meta}>
        {(meta) => (
          <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>{meta()}</div>
        )}
      </PresentWhileNode>
      {content()}
    </div>
  )
}

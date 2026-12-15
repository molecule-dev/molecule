import { type Component, Show } from 'solid-js'

import { PresentWhileNode, ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  CtaCardActionsProps,
  CtaCardBodyProps,
  CtaCardDescriptionProps,
  CtaCardEyebrowProps,
  CtaCardMediaProps,
  CtaCardProps,
  CtaCardTitleProps,
} from './types.js'

/**
 * Media container for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardMediaProps}).
 * @returns The rendered media container.
 */
export const CtaCardMedia: Component<CtaCardMediaProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.shrink0, props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Body column container for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardBodyProps}).
 * @returns The rendered body container.
 */
export const CtaCardBody: Component<CtaCardBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.flex1, cm.stack(2), props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Eyebrow label for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardEyebrowProps}).
 * @returns The rendered eyebrow label.
 */
export const CtaCardEyebrow: Component<CtaCardEyebrowProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Heading element (`<h3>`) for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardTitleProps}).
 * @returns The rendered card heading.
 */
export const CtaCardTitle: Component<CtaCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </h3>
  )
}

/**
 * Description paragraph for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export const CtaCardDescription: Component<CtaCardDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={props.className ? cm.cn(props.className) : undefined}>
      {props.children}
    </p>
  )
}

/**
 * Call-to-action wrapper for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardActionsProps}).
 * @returns The rendered actions wrapper.
 */
export const CtaCardActions: Component<CtaCardActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.sp('mt', 2), props.className)}>
      {props.children}
    </div>
  )
}

/**
 * A "soft sell" card used to promote a next-step action inside a page body
 * (e.g., "Connect your bank", "Invite teammates").
 *
 * Differs from `<EmptyState>` in being positioned in a list of cards rather
 * than filling the void. Supports a horizontal layout with the media slot
 * beside the text.
 *
 * This is the Solid counterpart of `@molecule/app-empty-state-react`'s
 * `CtaCard`: the same props (React names), the same ClassMap tokens, and the
 * same DOM for the same input.
 *
 * @param props - Component props (see {@link CtaCardProps}).
 * @returns The rendered CTA card.
 */
export const CtaCard: Component<CtaCardProps> = (props) => {
  const cm = getClassMap()
  /** The layout direction (React's `layout === 'horizontal' ? 'row' : 'col'`). */
  const horizontal = (): boolean => (props.layout ?? 'vertical') === 'horizontal'
  return (
    <section
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({
          direction: horizontal() ? 'row' : 'col',
          align: horizontal() ? 'center' : 'stretch',
          gap: 'md',
        }),
        cm.sp('p', 6),
        props.className,
      )}
    >
      <ResolveNode node={props.children}>
        {(extraChildren, hasChildren) => (
          <>
            <Show
              when={
                !hasChildren() ||
                'media' in props ||
                'eyebrow' in props ||
                'title' in props ||
                'description' in props ||
                'action' in props
              }
            >
              <PresentWhileNode node={props.media}>
                {(media) => <div class={cm.shrink0}>{media()}</div>}
              </PresentWhileNode>
              <div class={cm.cn(cm.flex1, cm.stack(2))}>
                <PresentWhileNode node={props.eyebrow}>
                  {(eyebrow) => (
                    <div class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                      {eyebrow()}
                    </div>
                  )}
                </PresentWhileNode>
                <h3 class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'))}>{props.title}</h3>
                {props.description && <p>{props.description}</p>}
                <PresentWhileNode node={props.action}>
                  {(action) => <div class={cm.sp('mt', 2)}>{action()}</div>}
                </PresentWhileNode>
              </div>
            </Show>
            {extraChildren()}
          </>
        )}
      </ResolveNode>
    </section>
  )
}

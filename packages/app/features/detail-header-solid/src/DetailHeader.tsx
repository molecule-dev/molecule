/**
 * Solid detail-page header: leading slot + title/subtitle + status +
 * right-aligned actions, with an optional meta row and an optional search
 * slot.
 *
 * Solid counterpart of `@molecule/app-detail-header-react`'s `DetailHeader` —
 * the same props (React names), the same ClassMap tokens, and the same DOM
 * for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { PresentWhileNode, ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  DetailHeaderActionsProps,
  DetailHeaderMainProps,
  DetailHeaderMetaProps,
  DetailHeaderProps,
  DetailHeaderSubtitleProps,
  DetailHeaderTitleProps,
} from './types.js'

/** The sticky header's inline style, exactly as React writes it. */
const stickyStyle = { position: 'sticky', top: '0px', 'z-index': 10 } as const

/**
 * Top flex row for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see {@link DetailHeaderMainProps}).
 * @returns The rendered main row.
 */
export const DetailHeaderMain: Component<DetailHeaderMainProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' }),
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Primary heading for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see {@link DetailHeaderTitleProps}).
 * @returns The rendered heading.
 */
export const DetailHeaderTitle: Component<DetailHeaderTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h1
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </h1>
  )
}

/**
 * Subtitle paragraph for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see {@link DetailHeaderSubtitleProps}).
 * @returns The rendered subtitle.
 */
export const DetailHeaderSubtitle: Component<DetailHeaderSubtitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Action controls group for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see {@link DetailHeaderActionsProps}).
 * @returns The rendered actions group.
 */
export const DetailHeaderActions: Component<DetailHeaderActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Metadata / chips row for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see {@link DetailHeaderMetaProps}).
 * @returns The rendered meta row.
 */
export const DetailHeaderMeta: Component<DetailHeaderMetaProps> = (props) => {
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
 * Header row for a detail page — leading slot + title/subtitle + status +
 * actions, with optional meta row and search slot.
 *
 * Different from `<PageHeader>` (used at the top of list/index pages)
 * in prioritising status + search + stickiness.
 *
 * @param props - Component props (see {@link DetailHeaderProps}).
 * @returns The rendered detail header.
 */
export const DetailHeader: Component<DetailHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.stack(2), props.className)}
      style={props.sticky ? stickyStyle : undefined}
    >
      <ResolveNode node={props.title}>
        {(title, hasTitle) => (
          <ResolveNode node={props.subtitle}>
            {(subtitle, hasSubtitle) => (
              <ResolveNode node={props.leading}>
                {(leading, hasLeading) => (
                  <ResolveNode node={props.status}>
                    {(status, hasStatus) => (
                      <ResolveNode node={props.search}>
                        {(search, hasSearch) => (
                          <ResolveNode node={props.actions}>
                            {(actions, hasActions) => (
                              <Show
                                when={
                                  hasTitle() ||
                                  hasSubtitle() ||
                                  hasLeading() ||
                                  hasStatus() ||
                                  hasSearch() ||
                                  hasActions()
                                }
                              >
                                <div
                                  class={cm.flex({
                                    justify: 'between',
                                    align: 'center',
                                    gap: 'md',
                                    wrap: 'wrap',
                                  })}
                                >
                                  <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                    {leading()}
                                    <div class={cm.stack(1)}>
                                      <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                        <h1
                                          class={cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'))}
                                        >
                                          {title()}
                                        </h1>
                                        {status()}
                                      </div>
                                      <Show when={hasSubtitle()}>
                                        <p class={cm.textSize('sm')}>{subtitle()}</p>
                                      </Show>
                                    </div>
                                  </div>
                                  <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                    {search()}
                                    {actions()}
                                  </div>
                                </div>
                              </Show>
                            )}
                          </ResolveNode>
                        )}
                      </ResolveNode>
                    )}
                  </ResolveNode>
                )}
              </ResolveNode>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
      <PresentWhileNode node={props.meta}>
        {(meta) => (
          <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>{meta()}</div>
        )}
      </PresentWhileNode>
      {props.children}
    </header>
  )
}

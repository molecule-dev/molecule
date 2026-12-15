/**
 * Solid page-top header: breadcrumbs, icon, title/subtitle pair, right-aligned
 * actions and a meta row.
 *
 * Solid counterpart of `@molecule/app-page-chrome-react`'s `PageHeader` — the
 * same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  PageHeaderActionsProps,
  PageHeaderHeadingProps,
  PageHeaderMetaProps,
  PageHeaderProps,
  PageHeaderRowProps,
  PageHeaderSubtitleProps,
  PageHeaderTitleProps,
} from './types.js'

/**
 * Two-column main row for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderRowProps}).
 * @returns The rendered row.
 */
export const PageHeaderRow: Component<PageHeaderRowProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'md' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Leading icon + title group for composing a {@link PageHeaderRow}.
 *
 * @param props - Component props (see {@link PageHeaderHeadingProps}).
 * @returns The rendered heading group.
 */
export const PageHeaderHeading: Component<PageHeaderHeadingProps> = (props) => {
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
 * Primary heading (`<h1>`) for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderTitleProps}).
 * @returns The rendered heading.
 */
export const PageHeaderTitle: Component<PageHeaderTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h1
      data-mol-id={props.dataMolId}
      class={
        props.emphasis === 'extrabold'
          ? cm.cn(cm.textSize('4xl'), cm.fontWeight('extrabold'), props.className)
          : cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), props.className)
      }
    >
      {props.children}
    </h1>
  )
}

/**
 * Supporting subheading paragraph for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderSubtitleProps}).
 * @returns The rendered subtitle.
 */
export const PageHeaderSubtitle: Component<PageHeaderSubtitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('base'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Right-aligned actions cluster for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderActionsProps}).
 * @returns The rendered actions wrapper.
 */
export const PageHeaderActions: Component<PageHeaderActionsProps> = (props) => {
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
 * Metadata row for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderMetaProps}).
 * @returns The rendered meta row.
 */
export const PageHeaderMeta: Component<PageHeaderMetaProps> = (props) => {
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
 * Standard page-top header with optional breadcrumbs, leading icon,
 * title / subtitle pair, meta row, and right-aligned actions.
 *
 * Layout: breadcrumbs, then a two-column row with title+subtitle on the
 * left and actions on the right, then optional meta.
 *
 * @param props - Component props (see {@link PageHeaderProps}).
 * @returns The rendered page header.
 */
export const PageHeader: Component<PageHeaderProps> = (props) => {
  const cm = getClassMap()
  const titleClass = (): string =>
    props.emphasis === 'extrabold'
      ? cm.cn(cm.textSize('4xl'), cm.fontWeight('extrabold'))
      : cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'))
  return (
    <ResolveNode node={props.breadcrumbs}>
      {(breadcrumbs, hasBreadcrumbs) => (
        <ResolveNode node={props.icon}>
          {(icon, hasIcon) => (
            <ResolveNode node={props.title}>
              {(title, hasTitle) => (
                <ResolveNode node={props.subtitle}>
                  {(subtitle, hasSubtitle) => (
                    <ResolveNode node={props.actions}>
                      {(actions, hasActions) => (
                        <ResolveNode node={props.meta}>
                          {(meta, hasMeta) => (
                            <ResolveNode node={props.children}>
                              {(extraChildren, hasChildren) => {
                                const hasLegacy = (): boolean =>
                                  hasBreadcrumbs() ||
                                  hasIcon() ||
                                  hasTitle() ||
                                  hasSubtitle() ||
                                  hasActions() ||
                                  hasMeta()
                                const showLegacy = (): boolean => hasLegacy() || !hasChildren()
                                return (
                                  <header
                                    class={cm.cn(cm.stack(3), props.className)}
                                    data-mol-id={props.dataMolId}
                                  >
                                    <Show when={showLegacy()}>
                                      {breadcrumbs()}
                                      <div
                                        class={cm.flex({
                                          justify: 'between',
                                          align: 'start',
                                          gap: 'md',
                                        })}
                                      >
                                        <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                          {icon()}
                                          <div class={cm.stack(1)}>
                                            <h1 class={titleClass()}>{title()}</h1>
                                            <Show when={hasSubtitle()}>
                                              <p class={cm.textSize('base')}>{subtitle()}</p>
                                            </Show>
                                          </div>
                                        </div>
                                        <Show when={hasActions()}>
                                          <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                            {actions()}
                                          </div>
                                        </Show>
                                      </div>
                                      <Show when={hasMeta()}>
                                        <div
                                          class={cm.flex({
                                            align: 'center',
                                            gap: 'sm',
                                            wrap: 'wrap',
                                          })}
                                        >
                                          {meta()}
                                        </div>
                                      </Show>
                                    </Show>
                                    {extraChildren()}
                                  </header>
                                )
                              }}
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
      )}
    </ResolveNode>
  )
}

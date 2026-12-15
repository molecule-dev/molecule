/**
 * Solid wiki / docs page header — breadcrumb + title + meta row + Edit/History
 * actions.
 *
 * Solid counterpart of `@molecule/app-wiki-page-header-react`'s
 * `WikiPageHeader` — the same props (React names), the same ClassMap tokens,
 * and the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { ResolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-solid'

import type {
  WikiPageHeaderActionsProps,
  WikiPageHeaderMainProps,
  WikiPageHeaderMetaProps,
  WikiPageHeaderProps,
  WikiPageHeaderTagsProps,
  WikiPageHeaderTitleProps,
} from './types.js'

/**
 * Top flex row pairing title and actions for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see {@link WikiPageHeaderMainProps}).
 * @returns The rendered main row.
 */
export const WikiPageHeaderMain: Component<WikiPageHeaderMainProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ justify: 'between', align: 'start', gap: 'md', wrap: 'wrap' }),
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Primary heading for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see {@link WikiPageHeaderTitleProps}).
 * @returns The rendered `<h1>` heading.
 */
export const WikiPageHeaderTitle: Component<WikiPageHeaderTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h1
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </h1>
  )
}

/**
 * Right-aligned action controls group for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see {@link WikiPageHeaderActionsProps}).
 * @returns The rendered actions group.
 */
export const WikiPageHeaderActions: Component<WikiPageHeaderActionsProps> = (props) => {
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
 * Metadata row (version, updated info, tags) for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see {@link WikiPageHeaderMetaProps}).
 * @returns The rendered meta row.
 */
export const WikiPageHeaderMeta: Component<WikiPageHeaderMetaProps> = (props) => {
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
 * Tag chips container for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see {@link WikiPageHeaderTagsProps}).
 * @returns The rendered tags span.
 */
export const WikiPageHeaderTags: Component<WikiPageHeaderTagsProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), props.className)}
    >
      {props.children}
    </span>
  )
}

/**
 * Wiki / docs / knowledge-base page header — breadcrumb + title + meta row
 * (version, updated time/by, tags) + Edit/History action buttons.
 *
 * The Edit / History buttons render only when `onEdit` / `onHistory` are
 * provided; their labels and the 'Updated' meta prefix go through
 * `useTranslation()` with React's exact keys and English defaults.
 *
 * @param props - Component props (see {@link WikiPageHeaderProps}).
 * @returns The rendered header.
 */
export const WikiPageHeader: Component<WikiPageHeaderProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <header class={cm.cn(cm.stack(2), props.className)}>
      <ResolveNode node={props.title}>
        {(title, hasTitle) => (
          <ResolveNode node={props.breadcrumb}>
            {(breadcrumb, hasBreadcrumb) => (
              <ResolveNode node={props.version}>
                {(version, hasVersion) => (
                  <ResolveNode node={props.updatedAt}>
                    {(updatedAt, hasUpdatedAt) => (
                      <ResolveNode node={props.updatedBy}>
                        {(updatedBy, hasUpdatedBy) => (
                          <ResolveNode node={props.tags}>
                            {(tags, hasTags) => (
                              <ResolveNode node={props.extraActions}>
                                {(extraActions, hasExtraActions) => (
                                  <Show
                                    when={
                                      hasTitle() ||
                                      hasBreadcrumb() ||
                                      hasVersion() ||
                                      hasUpdatedAt() ||
                                      hasUpdatedBy() ||
                                      hasTags() ||
                                      props.onEdit !== undefined ||
                                      props.onHistory !== undefined ||
                                      hasExtraActions()
                                    }
                                  >
                                    {breadcrumb()}
                                    <div
                                      class={cm.flex({
                                        justify: 'between',
                                        align: 'start',
                                        gap: 'md',
                                        wrap: 'wrap',
                                      })}
                                    >
                                      <h1 class={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'))}>
                                        {title()}
                                      </h1>
                                      <div class={cm.flex({ align: 'center', gap: 'sm' })}>
                                        {props.onEdit && (
                                          <Button variant="ghost" size="sm" onClick={props.onEdit}>
                                            {t('wiki.edit', {}, { defaultValue: 'Edit' })}
                                          </Button>
                                        )}
                                        {props.onHistory && (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            onClick={props.onHistory}
                                          >
                                            {t('wiki.history', {}, { defaultValue: 'History' })}
                                          </Button>
                                        )}
                                        {extraActions()}
                                      </div>
                                    </div>
                                    <div
                                      class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}
                                    >
                                      <Show when={hasVersion()}>
                                        <span
                                          class={cm.cn(
                                            cm.textSize('xs'),
                                            cm.fontWeight('semibold'),
                                          )}
                                        >
                                          {version()}
                                        </span>
                                      </Show>
                                      <Show when={hasUpdatedAt()}>
                                        <span class={cm.textSize('xs')}>
                                          {t('wiki.updatedAt', {}, { defaultValue: 'Updated' })}{' '}
                                          {updatedAt()}
                                        </span>
                                      </Show>
                                      <Show when={hasUpdatedBy()}>
                                        <span class={cm.textSize('xs')}>· {updatedBy()}</span>
                                      </Show>
                                      <Show when={hasTags()}>
                                        <span class={cm.flex({ align: 'center', gap: 'xs' })}>
                                          {tags()}
                                        </span>
                                      </Show>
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
        )}
      </ResolveNode>
      {props.children}
    </header>
  )
}

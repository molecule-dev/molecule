/**
 * Solid forum / discussion-board thread row.
 *
 * Solid counterpart of `@molecule/app-forum-thread-row-react`'s
 * `ForumThreadRow` — the same props (React names), the same ClassMap tokens,
 * and the same DOM for the same input.
 *
 * @module
 */

import { type Component, createUniqueId, Show } from 'solid-js'

import { PresentWhileNode, ResolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  ForumThreadRowBodyProps,
  ForumThreadRowExcerptProps,
  ForumThreadRowHeaderProps,
  ForumThreadRowMetaProps,
  ForumThreadRowProps,
  ForumThreadRowTagsProps,
  ForumThreadRowTitleProps,
  ForumThreadRowVotesProps,
} from './types.js'

/** Leading vote score / vote controls column for composing a {@link ForumThreadRow}. */
export const ForumThreadRowVotes: Component<ForumThreadRowVotesProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.shrink0, cm.textCenter, cm.stack(0), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Main flex-1 content column for composing a {@link ForumThreadRow}. */
export const ForumThreadRowBody: Component<ForumThreadRowBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.flex1, cm.stack(1), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/** Header row region for composing badges and title inside a {@link ForumThreadRow}. */
export const ForumThreadRowHeader: Component<ForumThreadRowHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/** Thread heading (`<h3>`) for composing a {@link ForumThreadRow}. */
export const ForumThreadRowTitle: Component<ForumThreadRowTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/** Body snippet paragraph (`<p>`) for composing a {@link ForumThreadRow}. */
export const ForumThreadRowExcerpt: Component<ForumThreadRowExcerptProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/** Metadata row region (author, timestamp, counts) for composing a {@link ForumThreadRow}. */
export const ForumThreadRowMeta: Component<ForumThreadRowMetaProps> = (props) => {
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

/** Tag chips row region for composing a {@link ForumThreadRow}. */
export const ForumThreadRowTags: Component<ForumThreadRowTagsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }), props.className)}
      style={{ 'align-self': 'flex-start' }}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Forum / discussion-board thread row. Shows the title, optional excerpt, vote
 * score + reply/view counts, pin/lock badges, author, and timestamp. Pass
 * `voteControls` to render up/down buttons inline.
 *
 * The marker labels ("Pinned" / "Locked", announced through `role="img"` +
 * `aria-label`) and the counter labels ("votes", "{{count}} replies",
 * "{{count}} views") go through `t()` with those English defaults — the same
 * text, through the same keys, React renders. The row has no root
 * `data-mol-id` prop, exactly like React.
 *
 * @param props - Component props (see {@link ForumThreadRowProps}).
 * @returns The rendered thread row.
 */
export const ForumThreadRow: Component<ForumThreadRowProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  // The row's own text, through the same keys React renders (each read is
  // reactive, so a locale switch re-renders).
  const pinnedLabel = (): string =>
    t('forumThreadRow.aria.pinned', undefined, { defaultValue: 'Pinned' })
  const lockedLabel = (): string =>
    t('forumThreadRow.aria.locked', undefined, { defaultValue: 'Locked' })
  const votesLabel = (): string =>
    t('forumThreadRow.label.votes', undefined, { defaultValue: 'votes' })
  const repliesText = (): string | undefined =>
    props.replyCount === undefined
      ? undefined
      : t(
          'forumThreadRow.label.replies',
          { count: props.replyCount },
          {
            defaultValue: '{{count}} replies',
          },
        )
  const viewsText = (): string | undefined =>
    props.viewCount === undefined
      ? undefined
      : t(
          'forumThreadRow.label.views',
          { count: props.viewCount },
          {
            defaultValue: '{{count}} views',
          },
        )
  // The open button is named by the title: the id goes on the `<h3>` itself,
  // so the row's accessible name is the thread title.
  const nameId = createUniqueId()
  const hasLegacyProps = (): boolean =>
    props.title !== undefined ||
    props.excerpt !== undefined ||
    props.voteScore !== undefined ||
    props.replyCount !== undefined ||
    props.viewCount !== undefined ||
    Boolean(props.pinned) ||
    Boolean(props.locked) ||
    props.author !== undefined ||
    props.createdAt !== undefined ||
    props.tags !== undefined ||
    props.voteControls !== undefined

  return (
    <article
      class={cm.cn(
        cm.flex({ align: 'start', gap: 'sm' }),
        cm.sp('p', 3),
        props.onClick ? cm.position('relative') : undefined,
        props.className,
      )}
    >
      <ResolveNode node={props.children}>
        {(resolvedChildren, hasChildren) => (
          <>
            {props.onClick && (
              <button
                type="button"
                aria-labelledby={!hasChildren() || hasLegacyProps() ? nameId : undefined}
                data-mol-id="forum-thread-row-open"
                onClick={() => props.onClick?.()}
                /* mol-bespoke-button: the whole row is the hit area, not a CTA — an
                   empty, transparent button over the row; the inline background/
                   border/padding are native resets. React writes the shorthand
                   `border: 'none'` and `padding: 0`, which the CSSOM serializes as
                   `border: medium` and `0px` — Solid writes the style attribute
                   directly, so the port writes that same serialized form (identical
                   computed style). */
                class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
                style={{ background: 'transparent', border: 'medium', padding: '0px' }}
              />
            )}
            <Show when={!hasChildren() || hasLegacyProps()}>
              <ResolveNode node={props.voteControls}>
                {(voteControls, hasVoteControls) => (
                  <>
                    {hasVoteControls() ? (
                      <div
                        class={cm.cn(
                          cm.shrink0,
                          props.onClick ? cm.position('relative') : undefined,
                        )}
                      >
                        {voteControls()}
                      </div>
                    ) : null}
                    {props.voteScore !== undefined && !hasVoteControls() ? (
                      <div class={cm.cn(cm.shrink0, cm.textCenter, cm.stack(0))}>
                        <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}>
                          {props.voteScore}
                        </span>
                        <span class={cm.textSize('xs')}>{votesLabel()}</span>
                      </div>
                    ) : null}
                  </>
                )}
              </ResolveNode>
              <div class={cm.cn(cm.flex1, cm.stack(1))}>
                <header class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
                  {props.pinned ? (
                    <span role="img" aria-label={pinnedLabel()} title={pinnedLabel()}>
                      📌
                    </span>
                  ) : null}
                  {props.locked ? (
                    <span role="img" aria-label={lockedLabel()} title={lockedLabel()}>
                      🔒
                    </span>
                  ) : null}
                  <h3
                    id={props.onClick ? nameId : undefined}
                    class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
                  >
                    {props.title}
                  </h3>
                </header>
                <PresentWhileNode node={props.excerpt}>
                  {(excerpt) => <p class={cm.textSize('sm')}>{excerpt()}</p>}
                </PresentWhileNode>
                <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
                  <PresentWhileNode node={props.author}>
                    {(author) => (
                      <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                        {author()}
                      </span>
                    )}
                  </PresentWhileNode>
                  <PresentWhileNode node={props.createdAt}>
                    {(createdAt) => (
                      <span class={cm.textSize('xs')}>
                        {'· '}
                        {createdAt()}
                      </span>
                    )}
                  </PresentWhileNode>
                  {repliesText() !== undefined ? (
                    <span class={cm.textSize('xs')}>{`· ${repliesText()}`}</span>
                  ) : null}
                  {viewsText() !== undefined ? (
                    <span class={cm.textSize('xs')}>{`· ${viewsText()}`}</span>
                  ) : null}
                </div>
                <PresentWhileNode node={props.tags}>
                  {(tags) => (
                    <div
                      class={cm.cn(
                        cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }),
                        props.onClick ? cm.position('relative') : undefined,
                      )}
                      style={{ 'align-self': 'flex-start' }}
                    >
                      {tags()}
                    </div>
                  )}
                </PresentWhileNode>
              </div>
            </Show>
            {resolvedChildren()}
          </>
        )}
      </ResolveNode>
    </article>
  )
}

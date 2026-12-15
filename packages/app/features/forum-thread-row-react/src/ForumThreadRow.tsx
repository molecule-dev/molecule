import { type ReactNode, useId } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ForumThreadRow}. */
export interface ForumThreadRowProps {
  /** Thread title. Optional when composing via `children`. */
  title?: ReactNode
  /** Optional snippet of the OP body. */
  excerpt?: ReactNode
  /** Aggregate vote score / upvotes. */
  voteScore?: number
  /** Reply count. */
  replyCount?: number
  /** View count. */
  viewCount?: number
  /** Optional pinned indicator. */
  pinned?: boolean
  /** Optional locked indicator. */
  locked?: boolean
  /** Author display. */
  author?: ReactNode
  /** Created-at display (relative or absolute). */
  createdAt?: ReactNode
  /** Tag chips. */
  tags?: ReactNode
  /** Right-side voting controls slot. */
  voteControls?: ReactNode
  /**
   * Activates the row: the whole row is clickable through a transparent native
   * button laid over it (Enter and Space activate it natively), named by the
   * title — the `<h3>` itself takes the generated id. The `voteControls` and
   * `tags` slots sit above that button and keep their own clicks.
   */
  onClick?: () => void
  /** Custom composable content rendered inside the thread row. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link ForumThreadRowVotes}. */
export interface ForumThreadRowVotesProps {
  /** Vote score or voting controls content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowBody}. */
export interface ForumThreadRowBodyProps {
  /** Primary thread body column content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowHeader}. */
export interface ForumThreadRowHeaderProps {
  /** Header row content (badges and title). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowTitle}. */
export interface ForumThreadRowTitleProps {
  /** Thread title text or elements. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowExcerpt}. */
export interface ForumThreadRowExcerptProps {
  /** Excerpt content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowMeta}. */
export interface ForumThreadRowMetaProps {
  /** Metadata items (author, timestamp, counts). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowTags}. */
export interface ForumThreadRowTagsProps {
  /** Tag chips content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Leading vote score / vote controls column for composing a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowVotesProps}).
 * @returns The rendered votes column.
 */
export function ForumThreadRowVotes({
  children,
  className,
  dataMolId,
}: ForumThreadRowVotesProps): ReactNode {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.shrink0, cm.textCenter, cm.stack(0 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Main flex-1 content column for composing a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowBodyProps}).
 * @returns The rendered body column.
 */
export function ForumThreadRowBody({
  children,
  className,
  dataMolId,
}: ForumThreadRowBodyProps): ReactNode {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(1 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Header row region for composing badges and title inside a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowHeaderProps}).
 * @returns The rendered header element.
 */
export function ForumThreadRowHeader({
  children,
  className,
  dataMolId,
}: ForumThreadRowHeaderProps): ReactNode {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Thread heading (`<h3>`) for composing a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowTitleProps}).
 * @returns The rendered title heading.
 */
export function ForumThreadRowTitle({
  children,
  className,
  dataMolId,
}: ForumThreadRowTitleProps): ReactNode {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Body snippet paragraph (`<p>`) for composing a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowExcerptProps}).
 * @returns The rendered excerpt paragraph.
 */
export function ForumThreadRowExcerpt({
  children,
  className,
  dataMolId,
}: ForumThreadRowExcerptProps): ReactNode {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Metadata row region (author, timestamp, counts) for composing a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowMetaProps}).
 * @returns The rendered metadata row.
 */
export function ForumThreadRowMeta({
  children,
  className,
  dataMolId,
}: ForumThreadRowMetaProps): ReactNode {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Tag chips row region for composing a {@link ForumThreadRow}.
 *
 * @param props - Component props (see {@link ForumThreadRowTagsProps}).
 * @returns The rendered tags row.
 */
export function ForumThreadRowTags({
  children,
  className,
  dataMolId,
}: ForumThreadRowTagsProps): ReactNode {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }), className)}
      webStyle={{ alignSelf: 'flex-start' }}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Forum / discussion-board thread row. Shows the title, optional
 * excerpt, vote score + reply/view counts, pin/lock badges, author,
 * and timestamp. Pass `voteControls` to render up/down buttons inline.
 * @param props - Component props (see {@link ForumThreadRowProps}).
 */
export function ForumThreadRow({
  title,
  excerpt: excerptProp,
  voteScore,
  replyCount,
  viewCount,
  pinned,
  locked,
  author: authorProp,
  createdAt: createdAtProp,
  tags: tagsProp,
  voteControls: voteControlsProp,
  onClick,
  children,
  className,
}: ForumThreadRowProps): ReactNode {
  const excerpt = slot(excerptProp)
  const author = slot(authorProp)
  const createdAt = slot(createdAtProp)
  const tags = slot(tagsProp)
  const voteControls = slot(voteControlsProp)
  const hasChildren = slot(children) !== undefined
  const hasLegacy =
    title !== undefined ||
    Boolean(excerpt) ||
    voteScore !== undefined ||
    replyCount !== undefined ||
    viewCount !== undefined ||
    Boolean(pinned) ||
    Boolean(locked) ||
    Boolean(author) ||
    Boolean(createdAt) ||
    Boolean(tags) ||
    Boolean(voteControls)
  const showLegacy = hasLegacy || !hasChildren
  const cm = getClassMap()
  const { t } = useTranslation()
  // The marker labels and the counter labels are the row's own text: they go
  // through t(), with these English defaults what English renders.
  const pinnedLabel = t('forumThreadRow.aria.pinned', undefined, { defaultValue: 'Pinned' })
  const lockedLabel = t('forumThreadRow.aria.locked', undefined, { defaultValue: 'Locked' })
  const votesLabel = t('forumThreadRow.label.votes', undefined, { defaultValue: 'votes' })
  const repliesText =
    replyCount === undefined
      ? undefined
      : t(
          'forumThreadRow.label.replies',
          { count: replyCount },
          { defaultValue: '{{count}} replies' },
        )
  const viewsText =
    viewCount === undefined
      ? undefined
      : t('forumThreadRow.label.views', { count: viewCount }, { defaultValue: '{{count}} views' })
  // The open button is named by the title: the id goes on the `<h3>` itself,
  // so the row's accessible name is the thread title.
  const nameId = useId()
  return (
    <Box
      as="article"
      className={cm.cn(
        cm.flex({ align: 'start', gap: 'sm' }),
        cm.sp('p', 3),
        onClick ? cm.position('relative') : undefined,
        className,
      )}
    >
      {onClick && (
        <Pressable
          as="button"
          type="button"
          aria-labelledby={showLegacy ? nameId : undefined}
          data-mol-id="forum-thread-row-open"
          onClick={() => onClick()}
          /* mol-bespoke-button: the whole row is the hit area, not a CTA — an
             empty, transparent button over the row; the inline background/
             border/padding are native resets. */
          className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
          webStyle={{ background: 'transparent', border: 'none', padding: 0 }}
        />
      )}
      {showLegacy && (
        <>
          {voteControls && (
            <Box
              as="div"
              className={cm.cn(cm.shrink0, onClick ? cm.position('relative') : undefined)}
            >
              {voteControls}
            </Box>
          )}
          {voteScore !== undefined && !voteControls && (
            <Box as="div" className={cm.cn(cm.shrink0, cm.textCenter, cm.stack(0 as const))}>
              <Text as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}>
                {voteScore}
              </Text>
              <Text as="span" className={cm.textSize('xs')}>
                {votesLabel}
              </Text>
            </Box>
          )}
          <Box as="div" className={cm.cn(cm.flex1, cm.stack(1 as const))}>
            <Box as="header" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              {pinned && (
                <Text as="span" role="img" aria-label={pinnedLabel} title={pinnedLabel}>
                  📌
                </Text>
              )}
              {locked && (
                <Text as="span" role="img" aria-label={lockedLabel} title={lockedLabel}>
                  🔒
                </Text>
              )}
              <Text
                as="h3"
                id={onClick ? nameId : undefined}
                className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
              >
                {title}
              </Text>
            </Box>
            {excerpt && (
              <Text as="p" className={cm.textSize('sm')}>
                {excerpt}
              </Text>
            )}
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              {author && (
                <Box as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                  {author}
                </Box>
              )}
              {createdAt && (
                <Box as="span" className={cm.textSize('xs')}>
                  · {createdAt}
                </Box>
              )}
              {repliesText !== undefined && (
                <Text as="span" className={cm.textSize('xs')}>
                  · {repliesText}
                </Text>
              )}
              {viewsText !== undefined && (
                <Text as="span" className={cm.textSize('xs')}>
                  · {viewsText}
                </Text>
              )}
            </Box>
            {tags && (
              <Box
                as="div"
                className={cm.cn(
                  cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }),
                  onClick ? cm.position('relative') : undefined,
                )}
                webStyle={{ alignSelf: 'flex-start' }}
              >
                {tags}
              </Box>
            )}
          </Box>
        </>
      )}
      {children}
    </Box>
  )
}

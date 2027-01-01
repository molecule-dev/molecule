/**
 * Nested comment tree with per-node collapse, auto-collapse below a configurable depth, and a parent-line indicator.
 *
 * Exports the `<ThreadTree>` recursive renderer plus the `Comment` type
 * and `defaultCollapsedDepth` prop. Used by link-aggregator, blog comments,
 * podcast, video-streaming, ai-customer-service-bot, and rag-knowledge-base
 * apps.
 *
 * Plain-string bodies render as complete paragraphs, preserve line breaks, and
 * wrap long words. Strings stay escaped text. Rich React bodies keep a block
 * container without an extra paragraph around their own block elements.
 *
 * @example
 * ```tsx
 * import { type JSX, useState } from 'react'
 *
 * import { type Comment, ThreadTree } from '@molecule/app-feature-thread-tree-react'
 *
 * function vote(comments: Comment[], id: string, next: boolean): Comment[] {
 *   return comments.map((comment) => {
 *     if (comment.id === id) {
 *       const delta = Number(next) - Number(Boolean(comment.upvoted))
 *       return { ...comment, upvoted: next, score: (comment.score ?? 0) + delta }
 *     }
 *     return comment.children ? { ...comment, children: vote(comment.children, id, next) } : comment
 *   })
 * }
 *
 * export function CommentsSection(props: {
 *   initialComments: Comment[]
 *   onReply: (id: string) => void
 * }): JSX.Element {
 *   const [comments, setComments] = useState(props.initialComments)
 *   return (
 *     <ThreadTree
 *       comments={comments}
 *       onReply={props.onReply}
 *       onUpvote={(id, next) => setComments((previous) => vote(previous, id, next))}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Map paginated roots and bounded direct replies into `Comment[]`:** flat backend
 *   comment lists return paginated roots (`parentId: null`) and direct-child pages per
 *   parent. Build `Comment.children` in one `Map` pass by `id`/`parentId`, and bound reply
 *   expansion (fixed breadth-first budget + cycle-safe `seen` set) instead of unbounded
 *   per-descendant N+1 fetches; preserve partial-tail recovery by rendering reached nodes
 *   if a reply page fails or hits budget.
 * - **Controlled mutations and formatting:** format ISO timestamps before passing
 *   `Comment.createdAt` (rendered verbatim in `<time>`), omit `parentId` on top-level
 *   creates (never `null`), guard stale loads/posts with request tickets across resource
 *   changes, and distinguish post failure from post-success refresh failure.
 * - **UI callbacks, i18n, and styling:** `onUpvote`, `onReply`, and `onCollapse` are
 *   optional controlled callbacks; text resolves through `t()`
 *   (`@molecule/app-locales-feature-thread-tree`) and styling through `getClassMap()`.
 *
 * @module
 */

export * from './ThreadTree.js'
export * from './types.js'

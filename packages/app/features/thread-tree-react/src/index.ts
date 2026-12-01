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
 * Pass each comment's replies in its `children` array. The optional
 * `onUpvote` and `onReply` callbacks enable the corresponding buttons.
 * The parent owns vote state and opens its reply form for the reported id.
 *
 * All UI text resolves through `t()` — install
 * `@molecule/app-locales-feature-thread-tree` for non-English
 * locales. All styling resolves through `getClassMap()` — no Tailwind
 * utilities live in this package.
 *
 * @module
 */

export * from './ThreadTree.js'
export * from './types.js'

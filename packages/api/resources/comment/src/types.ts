/**
 * Comment resource type definitions.
 *
 * Polymorphic comments that can attach to any resource type via
 * `resourceType` and `resourceId`. Supports threaded replies via `parentId`.
 *
 * @module
 */

/** Public display profile attached to a comment when `@molecule/api-resource-user` is loaded. */
export interface CommentAuthor {
  /** The user's canonical id. */
  id: string
  /** The public username, when set. */
  username: string | null
  /** The public display name, when set. */
  name: string | null
  /** The public biography, when set. */
  bio: string | null
  /** The public avatar URL, when set. */
  avatar: string | null
}

/**
 * A polymorphic comment attached to `(resourceType, resourceId)` with optional
 * threading via nullable `parentId` and optional sequential integer `number`.
 *
 * `userId` is `null` for guest comments; `authorName` is set for guests (and
 * `null`/stripped for authenticated users); `author` is optional and nullable
 * (`CommentAuthor | null | undefined`, hydrated when `@molecule/api-resource-user`
 * is loaded); `parentId` and `editedAt` are nullable (`string | null`).
 */
export interface Comment {
  /** Unique comment identifier. */
  id: string
  /** Stable integer identity on creates and paginated reads; absent on unnumbered imports. */
  number?: number
  /** The type of resource this comment is attached to (e.g. 'project', 'post'). */
  resourceType: string
  /** The ID of the resource this comment is attached to. */
  resourceId: string
  /** The ID of the user who created this comment, or `null` for guest comments. */
  userId: string | null
  /** Display name supplied for a guest comment, or `null` for authenticated comments. */
  authorName?: string | null
  /** Hydrated public author profile when `@molecule/api-resource-user` is loaded. */
  author?: CommentAuthor | null
  /** The parent comment ID for threaded replies, or `null` for top-level comments. */
  parentId: string | null
  /** The comment body text. */
  body: string
  /** When the comment was last edited, or `null` if never edited. */
  editedAt: string | null
  /** When the comment was created (ISO 8601). */
  createdAt: string
  /** When the comment was last updated (ISO 8601). */
  updatedAt: string
}

/**
 * Input for creating a new comment.
 */
export interface CreateCommentInput {
  /** The comment body text. */
  body: string
  /** Optional parent comment ID for threaded replies. */
  parentId?: string
  /** Display name when posting as an unauthenticated guest (ignored when signed in). */
  authorName?: string
}

/**
 * Input for updating an existing comment.
 */
export interface UpdateCommentInput {
  /** The updated comment body text. */
  body: string
}

/**
 * Options for paginated queries.
 */
export interface PaginationOptions {
  /** Maximum number of results to return. */
  limit?: number
  /** Number of results to skip. */
  offset?: number
  /** Sort direction by creation time (`'asc'` or `'desc'`). */
  order?: 'asc' | 'desc'
}

/**
 * Paginated comment list envelope (`{ data, total, limit, offset }`) returned by
 * `getCommentsByResource()`, `getReplies()`, `GET /:resourceType/:resourceId/comments`,
 * and `GET /comments/:commentId/replies`.
 */
export interface PaginatedResult<T> {
  /** The result items for the current page (`Comment[]`). */
  data: T[]
  /** Total number of matching items across all pages. */
  total: number
  /** Maximum number of results per page (default `20`; max `100` in `createCommentRouter`, `500` in portable handlers). */
  limit: number
  /** Number of results skipped (default `0`). */
  offset: number
}

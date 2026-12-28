/**
 * Comment input validation schemas.
 *
 * @module
 */

import { z } from 'zod'

/**
 * Storage and validation limits enforced for comments.
 */
export const COMMENT_LIMITS = {
  bodyMax: 10_000,
  authorNameMax: 120,
  maxDefaultLimit: 100,
} as const

/**
 * Schema for validating comment creation input.
 */
export const createCommentSchema = z.object({
  /** The comment body text. Must be non-empty after trimming and at most 10,000 characters. */
  body: z.string().trim().min(1).max(COMMENT_LIMITS.bodyMax),
  /** Optional parent comment ID for threaded replies. */
  parentId: z.string().uuid().optional(),
  /** Display name for guest comments (ignored when authenticated to prevent spoofing). */
  authorName: z.string().trim().min(1).max(COMMENT_LIMITS.authorNameMax).optional(),
})

/**
 * Schema for validating comment update input.
 */
export const updateCommentSchema = z.object({
  /** The updated comment body text. Must be non-empty after trimming and at most 10,000 characters. */
  body: z.string().trim().min(1).max(COMMENT_LIMITS.bodyMax),
})

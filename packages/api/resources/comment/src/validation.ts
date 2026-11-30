/**
 * Comment input validation schemas.
 *
 * @module
 */

import { z } from 'zod'

/**
 * Schema for validating comment creation input.
 */
export const createCommentSchema = z.object({
  /** The comment body text. Must be non-empty after trimming and at most 10,000 characters. */
  body: z.string().trim().min(1).max(10_000),
  /** Optional parent comment ID for threaded replies. */
  parentId: z.string().uuid().optional(),
  /** Display name for guest comments (ignored when authenticated to prevent spoofing). */
  authorName: z.string().trim().min(1).max(120).optional(),
})

/**
 * Schema for validating comment update input.
 */
export const updateCommentSchema = z.object({
  /** The updated comment body text. Must be non-empty after trimming and at most 10,000 characters. */
  body: z.string().trim().min(1).max(10_000),
})

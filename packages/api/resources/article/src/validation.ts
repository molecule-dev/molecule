/**
 * Article input validation schemas.
 *
 * @module
 */

import { z } from 'zod'

/** Tag names: trimmed, non-empty, at most 50 characters, at most 20 of them. */
const tagList = z.array(z.string().trim().min(1).max(50)).max(20)

/** Publication state for creating or updating an article. */
export const articleStatusSchema = z.enum(['draft', 'published'])

/** Publication state filter for listing articles. */
export const articleStatusFilterSchema = z.enum(['draft', 'published', 'all'])

/** Optional custom JSON metadata object (e.g. `{ coverImageUrl }`), bounded to 16 KB serialized. */
export const articleMetadataSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => JSON.stringify(value).length <= 16_384, {
    message: 'metadata must be at most 16 KB serialized',
  })

/**
 * Schema for creating an article.
 */
export const createArticleSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(1_000).optional(),
  body: z.string().trim().min(1).max(200_000),
  tagList: tagList.optional(),
  status: articleStatusSchema.optional(),
  metadata: articleMetadataSchema.optional(),
})

/**
 * Schema for updating an article (every field optional).
 */
export const updateArticleSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().max(1_000).optional(),
  body: z.string().trim().min(1).max(200_000).optional(),
  tagList: tagList.optional(),
  status: articleStatusSchema.optional(),
  preserveSlug: z.union([z.boolean(), z.literal('published')]).optional(),
  metadata: articleMetadataSchema.optional(),
})

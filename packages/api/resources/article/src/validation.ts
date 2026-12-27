/**
 * Article input validation schemas.
 *
 * @module
 */

import { z } from 'zod'

/**
 * Validation limits enforced by the article input schemas.
 */
export const ARTICLE_LIMITS = {
  titleMax: 300,
  descriptionMax: 1_000,
  bodyMax: 200_000,
  tagMaxLength: 50,
  tagMaxCount: 20,
  metadataMaxBytes: 16_384,
} as const

/** Tag names: trimmed, non-empty, bounded by {@link ARTICLE_LIMITS}. */
const tagList = z
  .array(z.string().trim().min(1).max(ARTICLE_LIMITS.tagMaxLength))
  .max(ARTICLE_LIMITS.tagMaxCount)

/** Publication state for creating or updating an article. */
export const articleStatusSchema = z.enum(['draft', 'published'])

/** Publication state filter for listing articles. */
export const articleStatusFilterSchema = z.enum(['draft', 'published', 'all'])

/** Optional custom JSON metadata object (e.g. `{ coverImageUrl }`), bounded to 16 KB serialized UTF-8. */
export const articleMetadataSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= ARTICLE_LIMITS.metadataMaxBytes,
    {
      message: 'metadata must be at most 16 KB serialized',
    },
  )

/**
 * Schema for creating an article.
 */
export const createArticleSchema = z.object({
  title: z.string().trim().min(1).max(ARTICLE_LIMITS.titleMax),
  description: z.string().max(ARTICLE_LIMITS.descriptionMax).optional(),
  body: z.string().trim().min(1).max(ARTICLE_LIMITS.bodyMax),
  tagList: tagList.optional(),
  status: articleStatusSchema.optional(),
  metadata: articleMetadataSchema.optional(),
})

/**
 * Schema for updating an article (every field optional).
 */
export const updateArticleSchema = z.object({
  title: z.string().trim().min(1).max(ARTICLE_LIMITS.titleMax).optional(),
  description: z.string().max(ARTICLE_LIMITS.descriptionMax).optional(),
  body: z.string().trim().min(1).max(ARTICLE_LIMITS.bodyMax).optional(),
  tagList: tagList.optional(),
  status: articleStatusSchema.optional(),
  preserveSlug: z.union([z.boolean(), z.literal('published')]).optional(),
  metadata: articleMetadataSchema.optional(),
})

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

/** Checks whether a value is a plain object (prototype is `Object.prototype` or `null`). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Recursively verifies that a value contains only JSON-compatible primitives, arrays, and plain objects. */
function isJsonCompatibleValue(value: unknown, seen: Set<object>): boolean {
  if (value === null) return true
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return true
  if (kind === 'number') return Number.isFinite(value)
  if (kind !== 'object') return false
  const obj = value as object
  if (seen.has(obj)) return false
  if (Array.isArray(obj)) {
    seen.add(obj)
    for (let i = 0; i < obj.length; i += 1) {
      if (!(i in obj) || !isJsonCompatibleValue(obj[i], seen)) {
        seen.delete(obj)
        return false
      }
    }
    seen.delete(obj)
    return true
  }
  if (!isPlainObject(obj)) return false
  if (Object.getOwnPropertySymbols(obj).length > 0) return false
  seen.add(obj)
  for (const key of Object.keys(obj)) {
    if (!isJsonCompatibleValue(obj[key], seen)) {
      seen.delete(obj)
      return false
    }
  }
  seen.delete(obj)
  return true
}

/**
 * Checks whether a value is a plain, recursively JSON-compatible record
 * (rejecting arrays, class instances, functions, symbols, `undefined`,
 * non-finite numbers, circular references, and throwing getters).
 *
 * @param value - Candidate metadata value.
 * @returns `true` when `value` is a plain JSON-compatible object.
 */
export function isJsonMetadataRecord(value: unknown): value is Record<string, unknown> {
  try {
    return isPlainObject(value) && isJsonCompatibleValue(value, new Set())
  } catch (_error) {
    return false
  }
}

/**
 * Safely checks whether a metadata object serializes within {@link ARTICLE_LIMITS.metadataMaxBytes} UTF-8 bytes.
 *
 * @param value - Plain metadata record.
 * @returns `true` when serialization succeeds and stays within the 16 KB UTF-8 limit.
 */
export function isWithinMetadataByteLimit(value: Record<string, unknown>): boolean {
  try {
    const serialized = JSON.stringify(value)
    return (
      typeof serialized === 'string' &&
      Buffer.byteLength(serialized, 'utf8') <= ARTICLE_LIMITS.metadataMaxBytes
    )
  } catch (_error) {
    return false
  }
}

/** Optional custom JSON metadata object (e.g. `{ coverImageUrl }`), bounded to 16 KB serialized UTF-8. */
export const articleMetadataSchema = z
  .unknown()
  .refine((value): value is Record<string, unknown> => isJsonMetadataRecord(value), {
    message: 'metadata must be a plain JSON-compatible object',
  })
  .refine((value) => isWithinMetadataByteLimit(value), {
    message: 'metadata must be at most 16 KB serialized',
  })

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

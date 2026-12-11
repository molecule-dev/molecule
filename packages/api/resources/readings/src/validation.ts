import { z } from 'zod'

/** Returns true when `value` parses to a valid finite timestamp. */
function isValidTimestamp(value: string): boolean {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    const d = new Date(Date.UTC(year, month - 1, day))
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
  }
  const ms = Date.parse(value)
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15
}

const timestampSchema = z.string().refine(isValidTimestamp, 'Invalid timestamp')

/** Supported time-bucket granularities for reading aggregation queries. */
export const GRANULARITIES = ['raw', '5min', 'hour', 'day'] as const

/** Zod schema for validating a single reading creation payload. */
export const readingCreateSchema = z.object({
  sensor_id: z.string().min(1).max(120),
  metric: z.string().min(1).max(80),
  value: z.number(),
  unit: z.string().max(40).nullable().optional(),
  recorded_at: timestampSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

/** Zod schema for validating a bulk readings creation payload (1–10 000 entries). */
export const readingBulkSchema = z.object({
  readings: z.array(readingCreateSchema).min(1).max(10_000),
})

/** Zod schema for validating reading list/query filter parameters. */
export const readingQuerySchema = z.object({
  sensor_id: z.string().optional(),
  metric: z.string().optional(),
  from: timestampSchema.optional(),
  to: timestampSchema.optional(),
  granularity: z.enum(GRANULARITIES).optional(),
  limit: z.coerce.number().int().min(1).max(10_000).optional(),
})

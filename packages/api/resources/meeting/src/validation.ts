import { z } from 'zod'

/** Returns true when `value` is a valid calendar YYYY-MM-DD date or parseable finite timestamp. */
function isValidDateInput(value: string): boolean {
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

const dateStringSchema = z.string().refine(isValidDateInput, 'Invalid date')

/** All valid status values a meeting can be in. */
export const MEETING_STATUSES = ['scheduled', 'in_progress', 'completed', 'cancelled'] as const

/** Zod schema for validating meeting creation payloads. */
export const meetingCreateSchema = z.object({
  title: z.string().min(1).max(255),
  description: z.string().max(2000).nullable().optional(),
  scheduled_at: dateStringSchema.nullable().optional(),
  attendees: z
    .array(z.object({ name: z.string().min(1), email: z.string().email().optional() }))
    .optional(),
})

/** Zod schema for validating meeting update payloads. */
export const meetingUpdateSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  description: z.string().max(2000).nullable().optional(),
  status: z.enum(MEETING_STATUSES).optional(),
  scheduled_at: dateStringSchema.nullable().optional(),
  started_at: dateStringSchema.nullable().optional(),
  ended_at: dateStringSchema.nullable().optional(),
  recording_url: z.string().url().nullable().optional(),
  transcript: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  attendees: z
    .array(z.object({ name: z.string().min(1), email: z.string().email().optional() }))
    .optional(),
})

/** Zod schema for validating action item creation payloads. */
export const actionItemCreateSchema = z.object({
  description: z.string().min(1).max(2000),
  assignee: z.string().nullable().optional(),
  due_date: dateStringSchema.nullable().optional(),
  source_excerpt: z.string().nullable().optional(),
})

/** Zod schema for validating action item update payloads. */
export const actionItemUpdateSchema = actionItemCreateSchema.partial().extend({
  is_completed: z.boolean().optional(),
})

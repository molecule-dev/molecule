/**
 * Zod schemas for task request bodies + query params.
 *
 * @module
 */

import { z } from 'zod'

/** Returns true when `value` is a valid calendar YYYY-MM-DD date or parseable ISO date string. */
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

/** Validates the request body for creating a new task. */
export const taskCreateSchema = z.object({
  title: z.string().min(1).max(1000),
  description: z.string().max(10_000).optional(),
  parent_id: z.string().uuid().nullable().optional(),
  priority: z.number().int().min(1).max(4).optional(),
  due_date: dateStringSchema.nullable().optional(),
  due_time: z.string().nullable().optional(),
  recurrence_rule: z.string().nullable().optional(),
  position: z.number().optional(),
})

/** Validates the request body for updating an existing task (all fields optional, plus completion flag). */
export const taskUpdateSchema = taskCreateSchema.partial().extend({
  is_completed: z.boolean().optional(),
})

/** Validates the request body for bulk-reordering tasks (array of id + position pairs). */
export const reorderSchema = z.object({
  tasks: z
    .array(
      z.object({
        id: z.string().uuid(),
        position: z.number(),
      }),
    )
    .min(1),
})

/** Validates query parameters for listing tasks (filtering, pagination, and due-date constraints). */
export const taskListQuerySchema = z.object({
  parent_id: z.string().uuid().nullable().optional(),
  completed: z.union([z.boolean(), z.stringbool()]).optional(),
  due_date: dateStringSchema.optional(),
  filter: z.enum(['today', 'upcoming']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
})

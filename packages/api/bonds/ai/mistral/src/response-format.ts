/**
 * Structured JSON output (`response_format`).
 *
 * @module
 */

import type { MistralJsonSchema, MistralResponseFormat } from './types.js'

/**
 * Build the `extraBody` that makes Mistral reply with JSON.
 *
 * With no argument the reply is any valid JSON (JSON mode) — Mistral requires
 * that a system or user message also tells the model to produce JSON. With a
 * schema the reply follows that JSON Schema (strict unless `strict: false`).
 * Either way the JSON arrives as ordinary `text` events: concatenate them,
 * then `JSON.parse` the result.
 *
 * @param schema - The schema the reply must follow. Omit it for plain JSON mode.
 * @returns An object to pass (or spread) as `ChatParams.extraBody`.
 */
export function jsonResponseFormat(schema?: MistralJsonSchema): {
  response_format: MistralResponseFormat
} {
  if (!schema) return { response_format: { type: 'json_object' } }
  return {
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: schema.name,
        schema: schema.schema,
        strict: schema.strict ?? true,
        ...(schema.description ? { description: schema.description } : {}),
      },
    },
  }
}

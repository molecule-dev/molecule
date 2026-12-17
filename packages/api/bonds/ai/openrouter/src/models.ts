/**
 * Lists the models OpenRouter serves (`GET /models`).
 *
 * @module
 */

import { OpenRouterResponseError } from './errors.js'
import { attributionHeaders, openrouterFetch, trackOpenRouterFailure } from './transport.js'
import type { ListModelsOptions, OpenRouterModel } from './types.js'
import { isRecord } from './utilities.js'

/**
 * The strings in a wire array, or `[]` when it is not one.
 *
 * @param value - The parsed value.
 * @returns The string entries.
 */
function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

/**
 * A positive finite number from the wire, or `undefined`.
 *
 * @param value - The parsed value.
 * @returns The number, or `undefined` when it is not one.
 */
function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Normalize one entry of OpenRouter's model list.
 *
 * @param raw - A model object whose `id` is a non-empty string.
 * @returns The normalized model.
 */
function toModel(raw: Record<string, unknown> & { id: string }): OpenRouterModel {
  const architecture = isRecord(raw.architecture) ? raw.architecture : {}
  const topProvider = isRecord(raw.top_provider) ? raw.top_provider : {}
  const pricing: Record<string, string> = {}
  if (isRecord(raw.pricing)) {
    for (const [key, value] of Object.entries(raw.pricing)) {
      if (typeof value === 'string') pricing[key] = value
    }
  }
  const description = typeof raw.description === 'string' ? raw.description : undefined
  const created = positive(raw.created)
  const contextLength = positive(raw.context_length) ?? positive(topProvider.context_length)
  const maxCompletionTokens = positive(topProvider.max_completion_tokens)
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
    ...(description ? { description } : {}),
    ...(created !== undefined ? { created } : {}),
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
    pricing,
    inputModalities: strings(architecture.input_modalities),
    outputModalities: strings(architecture.output_modalities),
    supportedParameters: strings(raw.supported_parameters),
  }
}

/**
 * Whether a list entry is a model object with a usable id.
 *
 * @param value - A list entry.
 * @returns `true` for an object whose `id` is a non-empty string.
 */
function hasId(value: unknown): value is Record<string, unknown> & { id: string } {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0
}

/**
 * List the models OpenRouter serves, with their context windows, prices and
 * supported parameters.
 *
 * The endpoint is public: `OPENROUTER_API_KEY` (or `options.apiKey`) is sent
 * when set, and the call works without one. Failures are reported to
 * `trackBondFailure` before they are thrown.
 *
 * @param options - Key, base URL and cancellation overrides.
 * @returns The models, in OpenRouter's order.
 * @throws {OpenRouterApiError} When OpenRouter answers with a non-2xx status.
 * @throws {OpenRouterResponseError} When the 2xx body is not a model list.
 */
export async function listModels(options: ListModelsOptions = {}): Promise<OpenRouterModel[]> {
  const response = await openrouterFetch({
    operation: 'listModels',
    method: 'GET',
    path: '/models',
    apiKey: options.apiKey || process.env.OPENROUTER_API_KEY || undefined,
    baseUrl: options.baseUrl,
    headers: attributionHeaders(),
    signal: options.signal,
  })

  let data: unknown
  try {
    data = await response.json()
  } catch (error) {
    if (options.signal?.aborted) throw error
    trackOpenRouterFailure('listModels', 'OpenRouterInvalidResponse')
    throw new OpenRouterResponseError(
      response.status,
      'OpenRouter returned a model list that is not JSON.',
    )
  }
  if (!isRecord(data) || !Array.isArray(data.data)) {
    trackOpenRouterFailure('listModels', 'OpenRouterInvalidResponse')
    throw new OpenRouterResponseError(
      response.status,
      'OpenRouter returned a model list without a data array.',
    )
  }
  return data.data.filter(hasId).map(toModel)
}

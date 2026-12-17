/**
 * Lists the models a Groq account can call (`GET /models`).
 *
 * @module
 */

import { groqFetch, trackGroqFailure } from './transport.js'
import type { GroqListModelsOptions, GroqModel } from './types.js'
import { isRecord } from './utilities.js'

/** Deadline for a listing whose caller passed no signal. */
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Narrow one entry of Groq's model list to a `GroqModel`.
 *
 * @param entry - One element of the response's `data` array.
 * @returns The model, or `undefined` when the entry has no id.
 */
function toModel(entry: unknown): GroqModel | undefined {
  if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) return undefined
  const model: GroqModel = { id: entry.id }
  if (typeof entry.owned_by === 'string') model.ownedBy = entry.owned_by
  if (typeof entry.created === 'number') model.created = entry.created
  if (typeof entry.active === 'boolean') model.active = entry.active
  if (typeof entry.context_window === 'number') model.contextWindow = entry.context_window
  if (typeof entry.max_completion_tokens === 'number') {
    model.maxCompletionTokens = entry.max_completion_tokens
  }
  return model
}

/**
 * List the models the configured Groq account can call, as Groq returns them
 * from `GET /models` (chat models and the speech models alike). Use an `id`
 * from the result as `ChatParams.model` or `GROQ_MODEL`.
 *
 * Unlike `chat()`, which reports failures as `error` events, this throws: a
 * `GroqApiError` when Groq rejects the request, the tagged config-missing
 * error when `GROQ_API_KEY` is not set, and the runtime's own error when no
 * response arrived. Each failure is reported to `trackBondFailure` first.
 *
 * @param options - Overrides for the API key and base URL, a timeout and an abort signal.
 * @returns The models, in Groq's order.
 */
export async function listModels(options: GroqListModelsOptions = {}): Promise<GroqModel[]> {
  const response = await groqFetch({
    operation: 'listModels',
    capability: 'Groq model listing',
    method: 'GET',
    path: '/models',
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    signal: options.signal,
    deadline: options.signal
      ? undefined
      : AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  })

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (error) {
    if (!options.signal?.aborted) trackGroqFailure('listModels', 'GroqInvalidResponse')
    throw error
  }
  const data = isRecord(parsed) ? parsed.data : undefined
  if (!Array.isArray(data)) {
    trackGroqFailure('listModels', 'GroqInvalidResponse')
    throw new Error('Groq returned a model list without a data array')
  }
  return data.map(toModel).filter((model): model is GroqModel => model !== undefined)
}

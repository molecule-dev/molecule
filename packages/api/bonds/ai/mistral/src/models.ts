/**
 * Model listing (`GET /models`).
 *
 * @module
 */

import { MistralApiError } from './errors.js'
import {
  apiErrorFrom,
  networkFailureName,
  reportFailure,
  requestHeaders,
  resolveApiKey,
  resolveBaseUrl,
} from './transport.js'
import type { MistralConfig, MistralModel } from './types.js'
import { isRecord, parseJson } from './utilities.js'

/** How long the model list may take to arrive. */
const LIST_TIMEOUT_MS = 30_000

/**
 * Read an optional string field.
 *
 * @param value - The field's value on the wire.
 * @returns The string, or `undefined` when it is missing or empty.
 */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

/**
 * Read an optional number field.
 *
 * @param value - The field's value on the wire.
 * @returns The number, or `undefined` when it is missing.
 */
const numeric = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Normalize one entry of Mistral's model list.
 *
 * @param entry - A model card from the response.
 * @returns The model, or `undefined` when the entry has no id.
 */
function toModel(entry: unknown): MistralModel | undefined {
  if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) return undefined
  const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {}
  return {
    id: entry.id,
    name: text(entry.name),
    description: text(entry.description),
    ownedBy: text(entry.owned_by),
    type: text(entry.type),
    maxContextLength: numeric(entry.max_context_length),
    aliases: Array.isArray(entry.aliases)
      ? entry.aliases.filter((alias) => typeof alias === 'string')
      : [],
    capabilities: {
      chat: capabilities.completion_chat === true,
      functionCalling: capabilities.function_calling === true,
      vision: capabilities.vision === true,
      reasoning: capabilities.reasoning === true,
      audio: capabilities.audio === true,
    },
    deprecation: text(entry.deprecation),
    deprecationReplacementModel: text(entry.deprecation_replacement_model),
    defaultTemperature: numeric(entry.default_model_temperature),
  }
}

/**
 * List the models the API key can use (`GET /models`), including the
 * account's fine-tuned models. Filter on `capabilities.chat` for the models
 * `chat()` accepts.
 *
 * Unlike `chat()`, this throws on failure: `MistralApiError` for a non-2xx
 * response, the tagged config-missing error when `MISTRAL_API_KEY` is not
 * set, and the underlying error for a network failure or timeout (30 s).
 *
 * @param config - Mistral-specific configuration. Unset fields are read from the environment.
 * @returns The models, in the order Mistral lists them.
 * @throws {MistralApiError} When Mistral answers with a non-2xx status or an unreadable list.
 */
export async function listModels(config: MistralConfig = {}): Promise<MistralModel[]> {
  const apiKey = resolveApiKey(config, 'listModels', 'Mistral model listing')

  let response: Response
  let body: string
  try {
    response = await fetch(`${resolveBaseUrl(config)}/models`, {
      method: 'GET',
      headers: requestHeaders(apiKey),
      redirect: 'error',
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    })
    body = await response.text()
  } catch (error) {
    reportFailure('listModels', networkFailureName(error))
    throw error
  }

  if (!response.ok) {
    const error = apiErrorFrom(response.status, body)
    reportFailure('listModels', `MistralHttp${error.status}`, error.code)
    throw error
  }

  const parsed = parseJson(body)
  const entries = isRecord(parsed) ? parsed.data : parsed
  if (!Array.isArray(entries)) {
    reportFailure('listModels', 'MistralInvalidResponse')
    throw new MistralApiError(response.status, undefined, 'the response was not a model list')
  }
  return entries.map(toModel).filter((model) => model !== undefined)
}

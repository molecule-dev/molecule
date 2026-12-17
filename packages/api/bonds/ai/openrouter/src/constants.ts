/**
 * OpenRouter defaults: the API base URL and the model used when none is configured.
 *
 * @module
 */

/**
 * OpenRouter's REST API base URL, version path included. Override with
 * `OPENROUTER_BASE_URL` or `OpenRouterConfig.baseUrl`.
 */
export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

/**
 * The model used when neither the request, `OpenRouterConfig.defaultModel` nor
 * `OPENROUTER_MODEL` names one: OpenRouter's Auto Router, which picks a model
 * per prompt and is billed at the price of the model it picked. Set
 * `OPENROUTER_MODEL` to a fixed id for predictable cost and behavior.
 */
export const OPENROUTER_DEFAULT_MODEL = 'openrouter/auto'

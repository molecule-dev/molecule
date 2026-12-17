/**
 * Groq defaults: the API base URL and the model used when none is configured.
 *
 * @module
 */

/**
 * Groq's OpenAI-compatible REST API base URL, version path included. Override
 * with `GROQ_BASE_URL` or `GroqConfig.baseUrl`.
 */
export const GROQ_DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1'

/**
 * The model used when neither the request, `GroqConfig.defaultModel` nor
 * `GROQ_MODEL` names one: a Groq production model that supports tool calls
 * and reasoning.
 */
export const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b'

/**
 * Internal metadata registry mapping LLM summarization providers created by
 * {@link createProvider} back to their configured options so cache keys reflect
 * configured `aiProvider` and `model` identities even when omitted per call.
 *
 * @module
 */

import type { AISummarizationProvider } from '@molecule/api-ai-summarization'

import type { LlmSummarizationConfig } from './provider.js'

const llmProviderConfigs = new WeakMap<AISummarizationProvider, LlmSummarizationConfig>()

/**
 * Records the {@link LlmSummarizationConfig} used to construct `provider`.
 *
 * @param provider - Provider instance returned by `createProvider`.
 * @param config - Shallow copy of the configuration passed to `createProvider`.
 */
export function registerLlmProviderConfig(
  provider: AISummarizationProvider,
  config: LlmSummarizationConfig,
): void {
  llmProviderConfigs.set(provider, { ...config })
}

/**
 * Retrieves the {@link LlmSummarizationConfig} recorded for `provider`, or
 * `undefined` for custom providers not created by `createProvider`.
 *
 * @param provider - Summarization provider instance, if any.
 * @returns Recorded configuration or `undefined`.
 */
export function getLlmProviderConfig(
  provider: AISummarizationProvider | null | undefined,
): LlmSummarizationConfig | undefined {
  return provider ? llmProviderConfigs.get(provider) : undefined
}

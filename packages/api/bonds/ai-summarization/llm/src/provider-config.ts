/**
 * Metadata and identity registry mapping LLM summarization providers created by
 * {@link createProvider} and providers wrapped via supported decoration helpers
 * back to their configured `aiProvider`, `model`, `policyId`, `validateSummary`,
 * and `maxAttempts` options so cache keys stay stable through transparent
 * decoration and isolated across distinct models or policies.
 *
 * @module
 */

import {
  type AISummarizationProvider,
  combineSummaryPolicyIds,
  composeSummaryValidators,
  normalizeSummaryPolicyId,
  type SummaryValidator,
} from '@molecule/api-ai-summarization'

import type { LlmSummarizationConfig } from './provider.js'

/**
 * Well-known symbol that custom provider wrappers may attach (via
 * {@link inheritSummarizerIdentity} or directly) to preserve wrapped provider
 * cache identity across decoration layers.
 */
export const SUMMARIZER_IDENTITY: symbol = Symbol.for('molecule.api-ai-summarization-llm.identity')

/** Optional identity and policy overrides attached to a decorated provider. */
export interface SummarizerIdentityOverrides {
  /** Underlying provider wrapped by this decorator, if any. */
  readonly wrapped?: AISummarizationProvider
  /** Explicit default model override attached to this wrapper. */
  readonly model?: string
  /** Explicit provider identity override for cache keys (omit for transparent decoration). */
  readonly provider?: string
  /** Stable policy identifier hashed into cache keys so distinct policies stay isolated. */
  readonly policyId?: string
  /** Validation predicate enforced on both fresh candidates and cached rows. */
  readonly validateSummary?: SummaryValidator
  /** Default bounded retry budget when callers omit `input.attempts`. */
  readonly maxAttempts?: number
}

/** Resolved effective identity and policy metadata walked across a provider chain. */
export interface ResolvedSummarizerIdentity {
  /** Merged LLM config when any provider in the chain was created by `createProvider`. */
  readonly llmConfig?: LlmSummarizationConfig
  /** Root underlying provider at the end of the wrapper chain, when present. */
  readonly rootProvider?: AISummarizationProvider
  /** Effective default model resolved across the wrapper chain (outer overrides inner). */
  readonly model?: string
  /** Explicit provider identity override on a wrapper, if any. */
  readonly provider?: string
  /** Effective composed policy identifier across the wrapper chain, if any. */
  readonly policyId?: string
  /** Composed validation predicate across the wrapper chain, if any. */
  readonly validateSummary?: SummaryValidator
  /** Effective bounded retry budget across the wrapper chain (outer overrides inner). */
  readonly maxAttempts?: number
}

interface StoredIdentityRecord extends SummarizerIdentityOverrides {
  readonly config?: LlmSummarizationConfig
}

const llmProviderConfigs = new WeakMap<AISummarizationProvider, LlmSummarizationConfig>()
const summarizerIdentities = new WeakMap<AISummarizationProvider, StoredIdentityRecord>()

const MAX_IDENTITY_CHAIN_DEPTH = 16

/** Trims an optional string value, collapsing blank or non-string values to `undefined`. */
function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Normalizes an optional positive integer retry budget. */
function normalizeOptionalAttempts(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : undefined
}

/** Attaches non-enumerable symbol metadata to extensible provider objects. */
function attachIdentitySymbol(
  provider: AISummarizationProvider,
  record: StoredIdentityRecord,
): void {
  if (!provider || typeof provider !== 'object' || !Object.isExtensible(provider)) return
  try {
    Object.defineProperty(provider, SUMMARIZER_IDENTITY, {
      value: Object.freeze({ ...record }),
      configurable: true,
      enumerable: false,
      writable: false,
    })
  } catch (_error) {
    // Frozen or proxy objects may refuse defineProperty; the WeakMap entry still holds metadata.
  }
}

/** Reads an attached symbol identity record if present on `provider`. */
function readSymbolIdentity(provider: AISummarizationProvider): StoredIdentityRecord | undefined {
  const raw: unknown = Reflect.get(provider, SUMMARIZER_IDENTITY)
  if (!raw || typeof raw !== 'object') return undefined
  return raw as StoredIdentityRecord
}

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
  const copy: LlmSummarizationConfig = { ...config }
  llmProviderConfigs.set(provider, copy)
  attachIdentitySymbol(provider, { config: copy })
}

/**
 * Links a wrapper or decorated provider to `base` so cache-key identity
 * (`aiProvider`, `model`, `policyId`, `validateSummary`, `maxAttempts`) is
 * preserved transparently through decoration.
 *
 * @param wrapper - Outer decorated provider instance.
 * @param base - Underlying provider instance being wrapped.
 * @param overrides - Optional model, provider, policyId, validator, or maxAttempts overrides.
 * @returns The `wrapper` instance for convenient chaining.
 */
export function inheritSummarizerIdentity<T extends AISummarizationProvider>(
  wrapper: T,
  base: AISummarizationProvider,
  overrides: Omit<SummarizerIdentityOverrides, 'wrapped'> = {},
): T {
  const record: StoredIdentityRecord = {
    wrapped: base,
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
    ...(overrides.provider !== undefined ? { provider: overrides.provider } : {}),
    ...(overrides.policyId !== undefined ? { policyId: overrides.policyId } : {}),
    ...(overrides.validateSummary !== undefined
      ? { validateSummary: overrides.validateSummary }
      : {}),
    ...(overrides.maxAttempts !== undefined ? { maxAttempts: overrides.maxAttempts } : {}),
  }
  summarizerIdentities.set(wrapper, record)
  attachIdentitySymbol(wrapper, record)
  return wrapper
}

/**
 * Walks any decoration or prototype chain starting at `provider` and resolves
 * its effective LLM config, default model, provider identity override, policy
 * identifier, composed validator, and retry budget.
 *
 * @param provider - Summarization provider instance, if any.
 * @returns Resolved identity metadata across the wrapper chain.
 */
export function resolveSummarizerIdentity(
  provider: AISummarizationProvider | null | undefined,
): ResolvedSummarizerIdentity {
  if (!provider || typeof provider !== 'object') return {}

  const chain: Array<{
    node: AISummarizationProvider
    config?: LlmSummarizationConfig
    meta?: StoredIdentityRecord
  }> = []
  const visited = new Set<object>()
  let current: AISummarizationProvider | undefined = provider

  for (let depth = 0; depth < MAX_IDENTITY_CHAIN_DEPTH && current; depth += 1) {
    if (visited.has(current)) break
    visited.add(current)

    const directConfig = llmProviderConfigs.get(current)
    const directMeta = summarizerIdentities.get(current)
    const symbolMeta = readSymbolIdentity(current)
    const mergedMeta: StoredIdentityRecord | undefined =
      directMeta || symbolMeta ? { ...(symbolMeta ?? {}), ...(directMeta ?? {}) } : undefined
    const nodeConfig = directConfig ?? mergedMeta?.config

    chain.push({
      node: current,
      ...(nodeConfig ? { config: nodeConfig } : {}),
      ...(mergedMeta ? { meta: mergedMeta } : {}),
    })

    if (mergedMeta?.wrapped && typeof mergedMeta.wrapped === 'object') {
      current = mergedMeta.wrapped
      continue
    }

    const proto: unknown = Object.getPrototypeOf(current)
    if (
      proto &&
      typeof proto === 'object' &&
      proto !== Object.prototype &&
      (llmProviderConfigs.has(proto as AISummarizationProvider) ||
        summarizerIdentities.has(proto as AISummarizationProvider) ||
        readSymbolIdentity(proto as AISummarizationProvider) !== undefined)
    ) {
      current = proto as AISummarizationProvider
      continue
    }

    break
  }

  let hasLlmConfig = false
  const mergedLlmConfig: LlmSummarizationConfig = {}
  let effectiveModel: string | undefined
  let effectiveProvider: string | undefined
  let effectiveMaxAttempts: number | undefined
  const policyIds: Array<string | undefined> = []
  const validators: Array<SummaryValidator | undefined> = []

  // Walk innermost -> outermost so outer overrides inner and validators/policies compose in order.
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const entry = chain[i]!
    const { node, config, meta } = entry

    if (config) {
      hasLlmConfig = true
      if (config.aiProvider !== undefined) mergedLlmConfig.aiProvider = config.aiProvider
      const cfgModel = normalizeOptionalText(config.model)
      if (cfgModel !== undefined) {
        mergedLlmConfig.model = cfgModel
        effectiveModel = cfgModel
      }
      const cfgAttempts = normalizeOptionalAttempts(config.maxAttempts)
      if (cfgAttempts !== undefined) {
        mergedLlmConfig.maxAttempts = cfgAttempts
        effectiveMaxAttempts = cfgAttempts
      }
      const cfgPolicy = normalizeSummaryPolicyId(config.policyId)
      if (cfgPolicy !== undefined) policyIds.push(cfgPolicy)
      if (typeof config.validateSummary === 'function') validators.push(config.validateSummary)
    }

    // Own or inherited string `.model` property on custom or decorated providers.
    const ownModel = normalizeOptionalText((node as { model?: unknown }).model)
    if (ownModel !== undefined) {
      effectiveModel = ownModel
      if (hasLlmConfig) mergedLlmConfig.model = ownModel
    }

    if (meta) {
      const metaModel = normalizeOptionalText(meta.model)
      if (metaModel !== undefined) {
        effectiveModel = metaModel
        if (hasLlmConfig) mergedLlmConfig.model = metaModel
      }
      const metaProvider = normalizeOptionalText(meta.provider)
      if (metaProvider !== undefined) effectiveProvider = metaProvider
      const metaAttempts = normalizeOptionalAttempts(meta.maxAttempts)
      if (metaAttempts !== undefined) {
        effectiveMaxAttempts = metaAttempts
        if (hasLlmConfig) mergedLlmConfig.maxAttempts = metaAttempts
      }
      const metaPolicy = normalizeSummaryPolicyId(meta.policyId)
      if (metaPolicy !== undefined) policyIds.push(metaPolicy)
      if (typeof meta.validateSummary === 'function') validators.push(meta.validateSummary)
    }
  }

  const effectivePolicyId = combineSummaryPolicyIds(...policyIds)
  const effectiveValidator = composeSummaryValidators(...validators)
  if (hasLlmConfig) {
    if (effectivePolicyId !== undefined) mergedLlmConfig.policyId = effectivePolicyId
    if (effectiveValidator !== undefined) mergedLlmConfig.validateSummary = effectiveValidator
  }

  const rootProvider = chain[chain.length - 1]?.node
  return {
    ...(hasLlmConfig ? { llmConfig: mergedLlmConfig } : {}),
    ...(rootProvider ? { rootProvider } : {}),
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
    ...(effectiveProvider !== undefined ? { provider: effectiveProvider } : {}),
    ...(effectivePolicyId !== undefined ? { policyId: effectivePolicyId } : {}),
    ...(effectiveValidator !== undefined ? { validateSummary: effectiveValidator } : {}),
    ...(effectiveMaxAttempts !== undefined ? { maxAttempts: effectiveMaxAttempts } : {}),
  }
}

/**
 * Retrieves the resolved {@link LlmSummarizationConfig} recorded for `provider`
 * (walking any supported decoration chain), or `undefined` for custom providers
 * not backed by `createProvider`.
 *
 * @param provider - Summarization provider instance, if any.
 * @returns Recorded or inherited configuration, or `undefined`.
 */
export function getLlmProviderConfig(
  provider: AISummarizationProvider | null | undefined,
): LlmSummarizationConfig | undefined {
  return resolveSummarizerIdentity(provider).llmConfig
}

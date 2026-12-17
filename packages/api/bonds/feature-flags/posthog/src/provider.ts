/**
 * PostHog implementation of `FeatureFlagProvider`.
 *
 * Flags are evaluated by PostHog (`POST /flags/?v=2`) with the project API
 * key, and flag definitions are read and written through PostHog's feature
 * flag REST API with a personal API key.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions even when
// provider.js is imported directly (not through the package barrel).
import './secrets.js'

import type {
  FeatureFlag,
  FeatureFlagProvider,
  FeatureFlagUpdate,
  FlagContext,
  FlagOperator,
  FlagRule,
} from '@molecule/api-feature-flags'

import { getClient } from './transport.js'
import type {
  PostHogConditionGroup,
  PostHogEvaluationResult,
  PostHogFeatureFlagProvider,
  PostHogFlagConfig,
  PostHogFlagDefinition,
  PostHogFlagEvaluation,
  PostHogFlagFilters,
  PostHogFlagWrite,
  PostHogPropertyFilter,
} from './types.js'

/** The `distinct_id` evaluated when a check carries no user id. */
const DEFAULT_ANONYMOUS_DISTINCT_ID = 'anonymous'

/** How long one user's evaluated flags are reused by default, in milliseconds. */
const DEFAULT_CACHE_TTL_MS = 30_000

/** The most users whose evaluated flags are kept at once; the oldest entry goes first. */
const CACHE_MAX_ENTRIES = 1_000

/**
 * PostHog's operator for each core operator. PostHog has no list operators for
 * person properties: `exact` and `is_not` with a list value mean "any of" and
 * "none of".
 */
const POSTHOG_OPERATORS: Record<FlagOperator, string> = {
  eq: 'exact',
  neq: 'is_not',
  in: 'exact',
  notIn: 'is_not',
  gt: 'gt',
  lt: 'lt',
}

/** The targeting the core interface can express: AND-combined rules plus a rollout percentage. */
interface Targeting {
  rules?: FlagRule[]
  percentage?: number
}

/** One user's evaluated flags and the time they stop being reused. */
interface CacheEntry {
  expiresAt: number
  result: Promise<PostHogEvaluationResult>
}

/**
 * Whether a rule value is one PostHog compares as a single value.
 *
 * @param value - The rule value.
 * @returns `true` for a string, a finite number or a boolean.
 */
const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value))

/**
 * Converts a core rule into a PostHog person property condition, refusing a
 * value PostHog would compare differently from the core's meaning.
 *
 * @param rule - The core targeting rule.
 * @returns The PostHog property condition.
 */
const toPropertyFilter = (rule: FlagRule): PostHogPropertyFilter => {
  const isList = rule.operator === 'in' || rule.operator === 'notIn'
  const isComparison = rule.operator === 'gt' || rule.operator === 'lt'
  const valid = isList
    ? Array.isArray(rule.value) && rule.value.every(isScalar)
    : isComparison
      ? typeof rule.value === 'number' && Number.isFinite(rule.value)
      : isScalar(rule.value)
  if (!valid) {
    const expected = isList
      ? 'a list of strings, numbers or booleans'
      : isComparison
        ? 'a finite number'
        : 'a string, a finite number or a boolean'
    throw new TypeError(
      `Feature flag rule on "${rule.attribute}" (${rule.operator}) needs ${expected} as its value`,
    )
  }
  return {
    key: rule.attribute,
    value: rule.value,
    operator: POSTHOG_OPERATORS[rule.operator],
    type: 'person',
  }
}

/**
 * Converts a PostHog person property condition into a core rule.
 *
 * @param property - The PostHog property condition.
 * @returns The core rule, or `undefined` when the core has no equivalent.
 */
const toFlagRule = (property: PostHogPropertyFilter): FlagRule | undefined => {
  if (property.type !== undefined && property.type !== 'person') return undefined
  const isList = Array.isArray(property.value)
  switch (property.operator ?? 'exact') {
    case 'exact':
      return { attribute: property.key, operator: isList ? 'in' : 'eq', value: property.value }
    case 'is_not':
      return { attribute: property.key, operator: isList ? 'notIn' : 'neq', value: property.value }
    case 'gt':
      return { attribute: property.key, operator: 'gt', value: property.value }
    case 'lt':
      return { attribute: property.key, operator: 'lt', value: property.value }
    default:
      return undefined
  }
}

/**
 * Builds the single PostHog release condition that means what the core's
 * `rules` and `percentage` mean: every rule must match, then the percentage
 * of matching users gets the flag.
 *
 * @param flag - The flag data being written.
 * @returns The release condition.
 */
const toConditionGroup = (flag: FeatureFlagUpdate): PostHogConditionGroup => {
  const { percentage } = flag
  if (
    percentage !== undefined &&
    !(Number.isFinite(percentage) && percentage >= 0 && percentage <= 100)
  ) {
    throw new RangeError(
      `Feature flag "${flag.name}" needs a percentage between 0 and 100, got ${String(percentage)}`,
    )
  }
  return {
    properties: (flag.rules ?? []).map(toPropertyFilter),
    rollout_percentage: percentage ?? null,
  }
}

/**
 * Reads a PostHog flag's targeting as core `rules` and `percentage`.
 *
 * @param filters - The flag's `filters` document.
 * @returns The targeting, or `undefined` when the core interface cannot express it
 *   (several release conditions, a forced variant, cohorts, other operators).
 */
const readTargeting = (filters: PostHogFlagFilters): Targeting | undefined => {
  const groups = filters.groups
  if (!groups || groups.length !== 1) return undefined
  const [group] = groups
  if (group.variant) return undefined

  const rules: FlagRule[] = []
  for (const property of group.properties ?? []) {
    const rule = toFlagRule(property)
    if (!rule) return undefined
    rules.push(rule)
  }

  const targeting: Targeting = {}
  if (rules.length > 0) targeting.rules = rules
  if (typeof group.rollout_percentage === 'number') targeting.percentage = group.rollout_percentage
  return targeting
}

/**
 * A comparable form of a flag's targeting, independent of key order.
 *
 * @param targeting - Rules and percentage.
 * @returns A string that is equal for equal targeting.
 */
const targetingKey = (targeting: Targeting): string =>
  JSON.stringify([
    (targeting.rules ?? []).map((rule) => [rule.attribute, rule.operator, rule.value]),
    targeting.percentage ?? null,
  ])

/**
 * Converts a PostHog flag definition into a `FeatureFlag`.
 *
 * @param definition - The PostHog flag definition.
 * @returns A normalized `FeatureFlag`.
 */
const toFeatureFlag = (definition: PostHogFlagDefinition): FeatureFlag => {
  const flag: FeatureFlag = {
    name: definition.key,
    enabled: definition.active,
    createdAt: new Date(definition.created_at),
    updatedAt: new Date(definition.updated_at ?? definition.created_at),
  }
  if (definition.name) flag.description = definition.name
  const targeting = readTargeting(definition.filters)
  if (targeting?.rules) flag.rules = targeting.rules
  if (targeting?.percentage !== undefined) flag.percentage = targeting.percentage
  return flag
}

/**
 * Creates a PostHog-backed feature flag provider.
 *
 * @param config - Optional provider configuration.
 * @returns A `FeatureFlagProvider` backed by PostHog, plus `evaluate` and
 *   `evaluateAll` for variants and payloads.
 */
export const createProvider = (config?: PostHogFlagConfig): PostHogFeatureFlagProvider => {
  const client = getClient()
  const anonymousDistinctId = config?.anonymousDistinctId || DEFAULT_ANONYMOUS_DISTINCT_ID
  const cacheTtlMs = config?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const project = { projectId: config?.projectId }
  const cache = new Map<string, CacheEntry>()

  /**
   * Evaluates every flag for a context. Checks for the same user and
   * attributes inside the cache window share one PostHog request.
   *
   * @param context - The evaluation context.
   * @returns The evaluation result.
   */
  const evaluateContext = (context?: FlagContext): Promise<PostHogEvaluationResult> => {
    const distinctId = context?.userId || anonymousDistinctId
    const load = (): Promise<PostHogEvaluationResult> =>
      client.evaluate({
        distinctId,
        personProperties: context?.attributes,
        evaluationRuntime: config?.evaluationRuntime,
        evaluationContexts: config?.evaluationContexts,
        timeoutMs: config?.timeoutMs,
      })
    if (cacheTtlMs <= 0) return load()

    const cacheKey = JSON.stringify([distinctId, context?.attributes ?? {}])
    const now = Date.now()
    const cached = cache.get(cacheKey)
    if (cached && cached.expiresAt > now) return cached.result

    // Deleting first moves the key to the end, so insertion order stays age order.
    cache.delete(cacheKey)
    if (cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    const entry: CacheEntry = { expiresAt: now + cacheTtlMs, result: load() }
    cache.set(cacheKey, entry)
    const forget = (): void => {
      if (cache.get(cacheKey) === entry) cache.delete(cacheKey)
    }
    // A failed or partial evaluation is not reused: the next check asks PostHog again.
    entry.result.then(
      (result) => {
        if (result.errorsWhileComputingFlags) forget()
      },
      (_error) => forget(),
    )
    return entry.result
  }

  /**
   * Finds one flag definition by its exact key.
   *
   * @param flag - The flag key.
   * @returns The definition, or `null` when PostHog has no such flag.
   */
  const findDefinition = async (flag: string): Promise<PostHogFlagDefinition | null> => {
    // PostHog matches `key` case-insensitively; the core's names are exact.
    const matches = await client.listFlags({ ...project, key: flag })
    return matches.find((definition) => definition.key === flag) ?? null
  }

  return {
    async isEnabled(flag: string, context?: FlagContext): Promise<boolean> {
      const { flags } = await evaluateContext(context)
      return Object.hasOwn(flags, flag) && flags[flag].enabled
    },

    async getFlag(flag: string): Promise<FeatureFlag | null> {
      const definition = await findDefinition(flag)
      return definition ? toFeatureFlag(definition) : null
    },

    async setFlag(flag: FeatureFlagUpdate): Promise<FeatureFlag> {
      // Built first: a rule or percentage PostHog cannot hold fails before any request.
      const group = toConditionGroup(flag)
      const existing = await findDefinition(flag.name)

      let saved: PostHogFlagDefinition
      if (existing) {
        const changes: PostHogFlagWrite = { active: flag.enabled, name: flag.description ?? '' }
        if (existing.version !== null) changes.version = existing.version
        // Targeting is written only when it changed, so toggling a flag never
        // replaces release conditions the core interface cannot express.
        if (targetingKey(flag) !== targetingKey(readTargeting(existing.filters) ?? {})) {
          changes.filters = { ...existing.filters, groups: [group] }
        }
        saved = await client.updateFlag(existing.id, changes, project)
      } else {
        saved = await client.createFlag(
          {
            key: flag.name,
            name: flag.description ?? '',
            active: flag.enabled,
            filters: { groups: [group] },
          },
          project,
        )
      }

      cache.clear()
      return toFeatureFlag(saved)
    },

    async getAllFlags(): Promise<FeatureFlag[]> {
      const definitions = await client.listFlags(project)
      return definitions
        .map(toFeatureFlag)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },

    async deleteFlag(flag: string): Promise<void> {
      const existing = await findDefinition(flag)
      if (!existing) {
        throw new Error(`Feature flag not found: ${flag}`)
      }

      // PostHog refuses a hard DELETE (405): a flag is deleted by marking it.
      const changes: PostHogFlagWrite = { deleted: true }
      if (existing.version !== null) changes.version = existing.version
      await client.updateFlag(existing.id, changes, project)
      cache.clear()
    },

    async evaluateForUser(userId: string, flags?: string[]): Promise<Record<string, boolean>> {
      const { flags: evaluated } = await evaluateContext({ userId })
      const names =
        flags && flags.length > 0
          ? flags.filter((name) => Object.hasOwn(evaluated, name))
          : Object.keys(evaluated)
      return Object.fromEntries(names.map((name) => [name, evaluated[name].enabled]))
    },

    async evaluate(flag: string, context?: FlagContext): Promise<PostHogFlagEvaluation> {
      const { flags } = await evaluateContext(context)
      // Copies: the caller may change a payload without changing the cached one.
      return Object.hasOwn(flags, flag)
        ? structuredClone(flags[flag])
        : { key: flag, enabled: false }
    },

    async evaluateAll(context?: FlagContext): Promise<Record<string, PostHogFlagEvaluation>> {
      const { flags } = await evaluateContext(context)
      return structuredClone(flags)
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: FeatureFlagProvider | null = null

/**
 * Default PostHog feature flags provider instance. Lazily initializes on
 * first property access with default options; keys, project and host are
 * read from the environment on every call.
 */
export const provider: FeatureFlagProvider = new Proxy({} as FeatureFlagProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})

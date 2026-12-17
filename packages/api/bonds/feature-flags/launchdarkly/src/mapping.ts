/**
 * Conversion between the core feature-flag model and LaunchDarkly's REST API.
 *
 * A core flag is a LaunchDarkly BOOLEAN flag, in one environment:
 *
 * - `enabled` is the environment's targeting switch (`on`).
 * - `rules` are the clauses of ONE targeting rule (LaunchDarkly AND-combines a
 *   rule's clauses); contexts the rule does not match are served `false`.
 * - `percentage` is the share of `true` in a percentage rollout — on that rule
 *   when there are rules, on the fallthrough otherwise.
 *
 * Reading is the inverse, and only for targeting of exactly that shape:
 * anything richer (several rules, segments, other operators or variations)
 * is LaunchDarkly-native and has no `rules` / `percentage` in the core model.
 *
 * Internal — not part of the package's public API.
 *
 * @module
 */

import type {
  FeatureFlag,
  FeatureFlagUpdate,
  FlagOperator,
  FlagRule,
} from '@molecule/api-feature-flags'

import type {
  ApiEnvironment,
  ApiFlag,
  Clause,
  SemanticInstruction,
  VariationOrRollout,
} from './wire.js'

/** Rollout weights are thousandths of a percent. */
const ROLLOUT_TOTAL = 100_000

/** The targeting half of a core flag, in one canonical form. */
export interface Targeting {
  /** The AND-combined rules; absent when there are none. */
  rules?: FlagRule[]
  /** The share served `true`, when it is below 100. */
  percentage?: number
}

/** Where a boolean flag keeps its `true` and `false` variations. */
interface BooleanVariations {
  /** Index of the `true` variation. */
  trueIndex: number
  /** Index of the `false` variation. */
  falseIndex: number
  /** Id of the `true` variation, for semantic patch instructions. */
  trueId: string | undefined
  /** Id of the `false` variation. */
  falseId: string | undefined
}

/** The LaunchDarkly operator and negation behind each core operator. */
const CLAUSE_SHAPES: Record<FlagOperator, { op: string; negate: boolean }> = {
  eq: { op: 'in', negate: false },
  neq: { op: 'in', negate: true },
  in: { op: 'in', negate: false },
  notIn: { op: 'in', negate: true },
  gt: { op: 'greaterThan', negate: false },
  lt: { op: 'lessThan', negate: false },
}

/**
 * Whether a value can be a clause value: LaunchDarkly compares strings,
 * numbers and booleans.
 *
 * @param value - The value to test.
 * @returns `true` for a string, a finite number or a boolean.
 */
const isClauseValue = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value))

/**
 * Writes an attribute name as a LaunchDarkly attribute reference. A name
 * that starts with `/` would be read as a path, so it is escaped.
 *
 * @param name - The core rule's attribute.
 * @returns The reference that names exactly that top-level attribute.
 */
const toAttributeReference = (name: string): string =>
  name.startsWith('/') ? `/${name.replace(/~/g, '~0').replace(/\//g, '~1')}` : name

/**
 * Reads a clause's attribute back as a top-level attribute name.
 *
 * @param attribute - The clause's attribute.
 * @param isReference - Whether a leading `/` makes it a path (true when the clause carries a context kind).
 * @returns The name, or `null` when the reference is a nested path.
 */
const fromAttributeReference = (attribute: string, isReference: boolean): string | null => {
  if (!isReference || !attribute.startsWith('/')) return attribute
  const path = attribute.slice(1)
  if (path === '' || path.includes('/')) return null
  return path.replace(/~1/g, '/').replace(/~0/g, '~')
}

/**
 * Finds the `true` and `false` variations of a flag.
 *
 * @param flag - The flag.
 * @returns Their positions and ids, or `null` when the flag is not boolean.
 */
const booleanVariations = (flag: ApiFlag): BooleanVariations | null => {
  const variations = flag.variations ?? []
  const trueIndex = variations.findIndex((variation) => variation.value === true)
  const falseIndex = variations.findIndex((variation) => variation.value === false)
  if (trueIndex < 0 || falseIndex < 0) return null
  return {
    trueIndex,
    falseIndex,
    trueId: variations[trueIndex]._id,
    falseId: variations[falseIndex]._id,
  }
}

/**
 * Validates one core rule and puts it in canonical form: a one-value `in` /
 * `notIn` is the same condition as `eq` / `neq`, and is written that way.
 *
 * @param rule - The rule from a `setFlag` call.
 * @param index - Its position, for the error message.
 * @returns The canonical rule.
 * @throws {TypeError} When LaunchDarkly cannot express the rule.
 */
const canonicalRule = (rule: FlagRule, index: number): FlagRule => {
  const label = `Rule ${index + 1}`
  const { attribute, operator, value } = rule
  if (typeof attribute !== 'string' || attribute === '') {
    throw new TypeError(`${label} needs a non-empty attribute`)
  }
  switch (operator) {
    case 'eq':
    case 'neq':
      if (!isClauseValue(value)) {
        throw new TypeError(
          `${label} (${attribute} ${operator}) needs a string, number or boolean value`,
        )
      }
      return { attribute, operator, value }
    case 'in':
    case 'notIn':
      if (!Array.isArray(value) || !value.every(isClauseValue)) {
        throw new TypeError(
          `${label} (${attribute} ${operator}) needs an array of strings, numbers or booleans`,
        )
      }
      return value.length === 1
        ? { attribute, operator: operator === 'in' ? 'eq' : 'neq', value: value[0] }
        : { attribute, operator, value: [...value] }
    case 'gt':
    case 'lt':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`${label} (${attribute} ${operator}) needs a number value`)
      }
      return { attribute, operator, value }
    default:
      throw new TypeError(`${label} has an unknown operator: ${String(operator)}`)
  }
}

/**
 * Validates the targeting of a `setFlag` call and puts it in canonical form,
 * so it can be compared with what LaunchDarkly holds.
 *
 * @param update - The `setFlag` payload.
 * @returns The canonical targeting.
 * @throws {TypeError} When a rule cannot be expressed in LaunchDarkly.
 * @throws {RangeError} When `percentage` is not a number from 0 to 100.
 */
export const normalizeTargeting = (update: FeatureFlagUpdate): Targeting => {
  const targeting: Targeting = {}
  if (update.rules && update.rules.length > 0) {
    targeting.rules = update.rules.map(canonicalRule)
  }
  const percentage = update.percentage
  if (percentage !== undefined) {
    if (
      typeof percentage !== 'number' ||
      !Number.isFinite(percentage) ||
      percentage < 0 ||
      percentage > 100
    ) {
      throw new RangeError(`percentage must be a number from 0 to 100, got ${String(percentage)}`)
    }
    // LaunchDarkly stores weights in thousandths of a percent.
    const rounded = Math.round(percentage * 1000) / 1000
    if (rounded < 100) targeting.percentage = rounded
  }
  return targeting
}

/**
 * Reads one LaunchDarkly clause as a core rule.
 *
 * @param clause - The clause.
 * @returns The rule, or `null` when the core operators cannot express it.
 */
const toFlagRule = (clause: Clause): FlagRule | null => {
  const kind = clause.contextKind
  if (
    (kind !== undefined && kind !== '' && kind !== 'user') ||
    typeof clause.attribute !== 'string'
  )
    return null
  // An empty context kind is an absent one: the attribute is a literal name.
  const attribute = fromAttributeReference(clause.attribute, kind !== undefined && kind !== '')
  const values = clause.values ?? []
  if (attribute === null || !values.every(isClauseValue)) return null
  const negate = clause.negate === true
  if (clause.op === 'in') {
    return values.length === 1
      ? { attribute, operator: negate ? 'neq' : 'eq', value: values[0] }
      : { attribute, operator: negate ? 'notIn' : 'in', value: values }
  }
  if (negate || values.length !== 1 || typeof values[0] !== 'number') return null
  if (clause.op === 'greaterThan') return { attribute, operator: 'gt', value: values[0] }
  if (clause.op === 'lessThan') return { attribute, operator: 'lt', value: values[0] }
  return null
}

/**
 * Reads the share of contexts a rule or fallthrough serves `true`.
 *
 * @param serve - The rule or fallthrough.
 * @param variations - Where the flag's `true` and `false` variations are.
 * @returns The percentage (0–100), or `null` when it serves another variation or a rollout the core model has no word for (bucketed by another attribute or context kind, or an experiment).
 */
const trueShare = (
  serve: VariationOrRollout | null | undefined,
  variations: BooleanVariations,
): number | null => {
  if (!serve) return null
  if (typeof serve.variation === 'number') {
    if (serve.variation === variations.trueIndex) return 100
    return serve.variation === variations.falseIndex ? 0 : null
  }
  const rollout = serve.rollout
  if (
    !rollout ||
    rollout.experimentAllocation ||
    (rollout.bucketBy !== undefined && rollout.bucketBy !== '' && rollout.bucketBy !== 'key') ||
    (rollout.contextKind !== undefined &&
      rollout.contextKind !== '' &&
      rollout.contextKind !== 'user')
  ) {
    return null
  }
  let trueWeight = 0
  let totalWeight = 0
  for (const slice of rollout.variations ?? []) {
    const weight = slice.weight ?? 0
    if (slice.variation === variations.trueIndex) trueWeight += weight
    else if (slice.variation !== variations.falseIndex && weight > 0) return null
    totalWeight += weight
  }
  return totalWeight === ROLLOUT_TOTAL ? trueWeight / 1000 : null
}

/**
 * Reads an environment's targeting in the core model.
 *
 * @param flag - The flag.
 * @param environment - Its configuration in one environment.
 * @returns The canonical targeting, or `null` when it is LaunchDarkly-native (not a boolean flag, more than one rule, a clause or rollout the core model cannot express, or rules whose non-matching contexts are not served `false`).
 */
export const readTargeting = (flag: ApiFlag, environment: ApiEnvironment): Targeting | null => {
  const variations = booleanVariations(flag)
  if (!variations) return null
  const fallthrough = trueShare(environment.fallthrough, variations)
  if (fallthrough === null) return null
  const rules = (environment.rules ?? []).filter((rule) => rule.disabled !== true)
  if (rules.length === 0) return fallthrough < 100 ? { percentage: fallthrough } : {}
  if (rules.length > 1 || fallthrough !== 0) return null
  const clauses = rules[0].clauses ?? []
  const share = trueShare(rules[0], variations)
  const converted = clauses.map(toFlagRule)
  if (share === null || clauses.length === 0) return null
  const flagRules: FlagRule[] = []
  for (const rule of converted) {
    if (rule === null) return null
    flagRules.push(rule)
  }
  return share < 100 ? { rules: flagRules, percentage: share } : { rules: flagRules }
}

/**
 * Picks one environment's configuration out of a flag.
 *
 * @param name - The flag key, for the error message.
 * @param flag - The flag.
 * @param environmentKey - The environment key (`LAUNCHDARKLY_ENV_KEY`).
 * @returns The environment's configuration.
 * @throws {Error} When LaunchDarkly returned no such environment for the flag.
 */
export const requireEnvironment = (
  name: string,
  flag: ApiFlag,
  environmentKey: string,
): ApiEnvironment => {
  const environments = flag.environments ?? {}
  const environment = Object.hasOwn(environments, environmentKey)
    ? environments[environmentKey]
    : undefined
  if (!environment) {
    throw new Error(
      `LaunchDarkly returned no "${environmentKey}" environment for flag "${name}". ` +
        'Set LAUNCHDARKLY_ENV_KEY to the key of an environment of the project.',
    )
  }
  return environment
}

/**
 * Converts a LaunchDarkly flag into a core `FeatureFlag`.
 *
 * @param name - The flag key.
 * @param flag - The flag from the REST API.
 * @param environmentKey - The environment whose configuration is reported.
 * @returns The core flag. `rules` and `percentage` are present only when the environment's targeting fits the core model.
 * @throws {Error} When LaunchDarkly returned no such environment for the flag.
 */
export const toFeatureFlag = (name: string, flag: ApiFlag, environmentKey: string): FeatureFlag => {
  const environment = requireEnvironment(name, flag, environmentKey)
  const createdAt = flag.creationDate ?? environment.lastModified ?? 0
  const result: FeatureFlag = {
    name,
    enabled: environment.on === true,
    createdAt: new Date(createdAt),
    updatedAt: new Date(environment.lastModified ?? createdAt),
  }
  if (flag.description) result.description = flag.description
  const targeting = readTargeting(flag, environment)
  if (targeting?.rules) result.rules = targeting.rules
  if (targeting?.percentage !== undefined) result.percentage = targeting.percentage
  return result
}

/**
 * Builds the request body that creates a core flag as a LaunchDarkly boolean
 * flag: variation 0 is `true`, variation 1 is `false`, and off serves `false`.
 *
 * @param update - The `setFlag` payload.
 * @returns The `POST /api/v2/flags/{projectKey}` body.
 */
export const buildCreateBody = (update: FeatureFlagUpdate): Record<string, unknown> => ({
  key: update.name,
  name: update.name,
  ...(update.description ? { description: update.description } : {}),
  variations: [{ value: true }, { value: false }],
  defaults: { onVariation: 0, offVariation: 1 },
})

/**
 * Builds the semantic patch instructions that bring a flag's environment to
 * the state a `setFlag` call asks for. Only what differs is instructed, so a
 * call that changes nothing yields no instructions.
 *
 * @param flag - The flag as LaunchDarkly holds it now.
 * @param environment - Its configuration in the managed environment.
 * @param update - The `setFlag` payload.
 * @param desired - The payload's targeting, from {@link normalizeTargeting}.
 * @returns The instructions, in the order LaunchDarkly applies them.
 * @throws {Error} When the flag has no `true` and `false` variations to serve.
 */
export const buildInstructions = (
  flag: ApiFlag,
  environment: ApiEnvironment,
  update: FeatureFlagUpdate,
  desired: Targeting,
): SemanticInstruction[] => {
  const variations = booleanVariations(flag)
  const trueId = variations?.trueId
  const falseId = variations?.falseId
  if (!variations || !trueId || !falseId) {
    throw new Error(
      `LaunchDarkly flag "${update.name}" has no true and false variations. ` +
        'setFlag manages boolean flags only; change a multivariate flag in LaunchDarkly.',
    )
  }

  /**
   * What serves the given share of `true`: a variation, or a rollout.
   *
   * @param percentage - The share, absent for everyone.
   * @returns The instruction fields.
   */
  const serve = (percentage: number | undefined): Record<string, unknown> => {
    if (percentage === undefined) return { variationId: trueId }
    const trueWeight = Math.round(percentage * 1000)
    if (trueWeight <= 0) return { variationId: falseId }
    return {
      rolloutContextKind: 'user',
      rolloutWeights: { [trueId]: trueWeight, [falseId]: ROLLOUT_TOTAL - trueWeight },
    }
  }

  const instructions: SemanticInstruction[] = []
  if (update.enabled !== (environment.on === true)) {
    instructions.push({ kind: update.enabled ? 'turnFlagOn' : 'turnFlagOff' })
  }
  if (environment.offVariation !== variations.falseIndex) {
    instructions.push({ kind: 'updateOffVariation', variationId: falseId })
  }
  const rule = desired.rules && {
    clauses: desired.rules.map((flagRule) => ({
      contextKind: 'user',
      attribute: toAttributeReference(flagRule.attribute),
      ...CLAUSE_SHAPES[flagRule.operator],
      values: Array.isArray(flagRule.value) ? flagRule.value : [flagRule.value],
    })),
    ...serve(desired.percentage),
  }
  const current = readTargeting(flag, environment)
  const targetingDiffers = current === null || JSON.stringify(current) !== JSON.stringify(desired)
  const hasRules = (environment.rules ?? []).some((entry) => entry.disabled !== true)
  if (targetingDiffers && (rule || hasRules)) {
    instructions.push({ kind: 'replaceRules', rules: rule ? [rule] : [] })
  }
  // With rules, a context they do not match is served `false`; without, the
  // default rule carries the percentage.
  const fallthroughShare = rule ? 0 : (desired.percentage ?? 100)
  if (trueShare(environment.fallthrough, variations) !== fallthroughShare) {
    instructions.push({
      kind: 'updateFallthroughVariationOrRollout',
      ...(rule ? { variationId: falseId } : serve(desired.percentage)),
    })
  }
  const description = update.description ?? ''
  if (description !== (flag.description ?? '')) {
    instructions.push({ kind: 'updateDescription', value: description })
  }
  return instructions
}

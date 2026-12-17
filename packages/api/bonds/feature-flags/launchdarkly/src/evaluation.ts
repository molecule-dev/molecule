/**
 * Local LaunchDarkly flag evaluation.
 *
 * Evaluates a flag from the SDK polling payload the way LaunchDarkly's
 * server-side SDKs do: off variation, prerequisites, individual targets,
 * rules (with segments) in order, then the fallthrough, with percentage
 * rollouts bucketed by LaunchDarkly's SHA-1 hash. Pure and synchronous — no
 * request per check — and deterministic: one context always gets one answer.
 *
 * The core `FlagContext` is evaluated as ONE LaunchDarkly context of kind
 * `user`: `userId` is its `key` and `attributes` are its attributes. Anything
 * that needs another context kind, or a big segment, does not match.
 *
 * Internal — not part of the package's public API.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import type { FlagContext } from '@molecule/api-feature-flags'

import type {
  Clause,
  Prerequisite,
  SdkFlag,
  SdkPayload,
  SdkSegment,
  SegmentRule,
  SegmentTarget,
  VariationOrRollout,
} from './wire.js'

/** The one context kind a core `FlagContext` stands for. */
const USER_KIND = 'user'

/**
 * LaunchDarkly divides the first 15 hex digits of the SHA-1 by
 * `0xFFFFFFFFFFFFFFF`. As a double that divisor is exactly 2^60, which is
 * what its JavaScript SDK computes with too.
 */
const BUCKET_SCALE = 2 ** 60

/** Rollout weights are thousandths of a percent. */
const ROLLOUT_TOTAL = 100_000

/** RFC 3339 date-time, the only string form LaunchDarkly's date operators accept. */
const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** Semantic version; LaunchDarkly lets the minor and patch numbers be left out. */
const SEMVER =
  /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * A flag or segment that cannot be evaluated: it refers to itself, or a rule
 * serves nothing. LaunchDarkly's SDKs serve the caller's default for these,
 * which for `isEnabled` is `false`.
 */
class MalformedFlagError extends Error {}

/** The `user` context a check is evaluated for. */
interface EvaluationContext {
  /** The context key (`FlagContext.userId`), when the check named a user. */
  key: string | undefined
  /** The context's attributes (`FlagContext.attributes`). */
  attributes: Record<string, unknown>
}

/** Compares one context value with one clause value. */
type Operator = (actual: unknown, expected: unknown) => boolean

/**
 * Whether a value is a JSON object (not an array, not null).
 *
 * @param value - The value to test.
 * @returns `true` for a plain object.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether a context kind on the wire means `user` (absent and empty do too).
 *
 * @param kind - The `contextKind` of a clause, target or rollout.
 * @returns `true` when the core context can answer for it.
 */
const isUserKind = (kind: string | undefined): boolean =>
  kind === undefined || kind === '' || kind === USER_KIND

/**
 * Whether a clause's or rollout's attribute is an attribute reference (a
 * leading `/` makes it a path) rather than a literal name. LaunchDarkly reads
 * it as a reference only when a context kind is set; an empty kind is the
 * same as an absent one, as it is for {@link isUserKind}.
 *
 * @param kind - The `contextKind` of the clause, or the rollout's context kind.
 * @returns `true` when the attribute is a reference.
 */
const isAttributeReference = (kind: string | undefined): boolean =>
  kind !== undefined && kind !== ''

/**
 * Reads a date operand as Unix milliseconds.
 *
 * @param value - A number of milliseconds, or an RFC 3339 string.
 * @returns The timestamp, or `null` when the value is not a date.
 */
const toTimestamp = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !RFC_3339.test(value)) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

/** A parsed semantic version: the three numbers and the prerelease identifiers. */
interface SemVer {
  /** Major, minor and patch. */
  numbers: [number, number, number]
  /** Prerelease identifiers; empty for a release. */
  prerelease: string[]
}

/**
 * Parses a semantic version operand.
 *
 * @param value - The operand.
 * @returns The version, or `null` when the value is not one.
 */
const toSemVer = (value: unknown): SemVer | null => {
  const match = typeof value === 'string' ? SEMVER.exec(value) : null
  if (!match) return null
  return {
    numbers: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/**
 * Orders two prerelease identifiers by the semver rules: numeric ones by
 * value and before alphanumeric ones, the rest in ASCII order.
 *
 * @param left - An identifier of the first version.
 * @param right - The identifier at the same position of the second.
 * @returns Negative, zero or positive, like a sort comparator.
 */
const comparePrereleaseIdentifiers = (left: string, right: string): number => {
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Orders two semantic versions by precedence (build metadata is ignored).
 *
 * @param left - The first version.
 * @param right - The second version.
 * @returns Negative, zero or positive, like a sort comparator.
 */
const compareSemVer = (left: SemVer, right: SemVer): number => {
  for (let i = 0; i < 3; i++) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i]
  }
  // A release outranks its own prereleases.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return right.prerelease.length - left.prerelease.length
  }
  const shared = Math.min(left.prerelease.length, right.prerelease.length)
  for (let i = 0; i < shared; i++) {
    const order = comparePrereleaseIdentifiers(left.prerelease[i], right.prerelease[i])
    if (order !== 0) return order
  }
  return left.prerelease.length - right.prerelease.length
}

/**
 * Tests a string against a clause's regular expression.
 *
 * @param text - The context value.
 * @param pattern - The pattern from the clause.
 * @returns `true` when the pattern matches.
 */
const matchesPattern = (text: string, pattern: string): boolean => {
  try {
    return new RegExp(pattern).test(text)
  } catch (_error) {
    // Intentional: a pattern this runtime cannot compile matches nothing, the
    // same answer LaunchDarkly's SDKs give for an invalid expression.
    return false
  }
}

/**
 * Builds an operator that only compares two strings.
 *
 * @param test - The comparison.
 * @returns The operator; any other operand type is a non-match.
 */
const onStrings =
  (test: (actual: string, expected: string) => boolean): Operator =>
  (actual, expected) =>
    typeof actual === 'string' && typeof expected === 'string' && test(actual, expected)

/**
 * Builds an operator that only compares two numbers.
 *
 * @param test - The comparison.
 * @returns The operator; any other operand type is a non-match.
 */
const onNumbers =
  (test: (actual: number, expected: number) => boolean): Operator =>
  (actual, expected) =>
    typeof actual === 'number' && typeof expected === 'number' && test(actual, expected)

/**
 * Builds an operator that only compares two dates.
 *
 * @param test - The comparison, on Unix milliseconds.
 * @returns The operator; an operand that is not a date is a non-match.
 */
const onDates =
  (test: (actual: number, expected: number) => boolean): Operator =>
  (actual, expected) => {
    const left = toTimestamp(actual)
    const right = toTimestamp(expected)
    return left !== null && right !== null && test(left, right)
  }

/**
 * Builds an operator that only compares two semantic versions.
 *
 * @param test - What the precedence order must be for a match.
 * @returns The operator; an operand that is not a version is a non-match.
 */
const onVersions =
  (test: (order: number) => boolean): Operator =>
  (actual, expected) => {
    const left = toSemVer(actual)
    const right = toSemVer(expected)
    return left !== null && right !== null && test(compareSemVer(left, right))
  }

/** LaunchDarkly's clause operators (`segmentMatch` is handled apart). */
const OPERATORS = new Map<string, Operator>([
  ['in', (actual, expected) => actual === expected],
  ['startsWith', onStrings((actual, expected) => actual.startsWith(expected))],
  ['endsWith', onStrings((actual, expected) => actual.endsWith(expected))],
  ['contains', onStrings((actual, expected) => actual.includes(expected))],
  ['matches', onStrings(matchesPattern)],
  ['lessThan', onNumbers((actual, expected) => actual < expected)],
  ['lessThanOrEqual', onNumbers((actual, expected) => actual <= expected)],
  ['greaterThan', onNumbers((actual, expected) => actual > expected)],
  ['greaterThanOrEqual', onNumbers((actual, expected) => actual >= expected)],
  ['before', onDates((actual, expected) => actual < expected)],
  ['after', onDates((actual, expected) => actual > expected)],
  ['semVerEqual', onVersions((order) => order === 0)],
  ['semVerLessThan', onVersions((order) => order < 0)],
  ['semVerGreaterThan', onVersions((order) => order > 0)],
])

/**
 * Reads a top-level attribute of the context. `key`, `kind` and `anonymous`
 * are LaunchDarkly's built-ins; everything else is an own property of
 * `FlagContext.attributes`.
 *
 * @param context - The context.
 * @param name - The attribute name.
 * @returns The value, or `undefined` when the context has none.
 */
const topLevelValue = (context: EvaluationContext, name: string): unknown => {
  if (name === 'key') return context.key
  if (name === 'kind') return USER_KIND
  if (name === 'anonymous') return context.attributes.anonymous === true
  return Object.hasOwn(context.attributes, name) ? context.attributes[name] : undefined
}

/**
 * Reads the attribute a clause or rollout names.
 *
 * @param context - The context.
 * @param attribute - The attribute name, or a reference such as `/address/city`.
 * @param isReference - Whether a leading `/` makes it a path (true when the clause or rollout carries a context kind).
 * @returns The value, or `undefined` when the context has none.
 */
const attributeValue = (
  context: EvaluationContext,
  attribute: string,
  isReference: boolean,
): unknown => {
  if (!isReference || !attribute.startsWith('/')) return topLevelValue(context, attribute)
  const path = attribute
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  if (path.some((part) => part === '')) return undefined
  let value = topLevelValue(context, path[0])
  for (const part of path.slice(1)) {
    if (!isPlainObject(value) || !Object.hasOwn(value, part)) return undefined
    value = value[part]
  }
  return value
}

/**
 * Places the context in a rollout bucket, a number from 0 to 1.
 *
 * @param context - The context.
 * @param hashPrefix - `<flag or segment key>.<salt>`, or the rollout's seed.
 * @param bucketBy - The attribute to hash; absent means the context key.
 * @param contextKind - The kind of context the rollout buckets.
 * @returns The bucket; 0 when the context has no value to hash.
 */
const bucketOf = (
  context: EvaluationContext,
  hashPrefix: string,
  bucketBy: string | undefined,
  contextKind: string | undefined,
): number => {
  if (!isUserKind(contextKind)) return 0
  const value = attributeValue(context, bucketBy || 'key', isAttributeReference(contextKind))
  const id =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isInteger(value)
        ? String(value)
        : null
  if (id === null) return 0
  const hash = createHash('sha1').update(`${hashPrefix}.${id}`).digest('hex')
  return Number.parseInt(hash.slice(0, 15), 16) / BUCKET_SCALE
}

/**
 * Whether a list of context keys names the key.
 *
 * @param values - The listed keys.
 * @param key - The context key.
 * @returns `true` when listed.
 */
const lists = (values: string[] | null | undefined, key: string): boolean =>
  Array.isArray(values) && values.includes(key)

/**
 * Whether any `user` entry of a segment's per-kind lists names the key.
 *
 * @param targets - `includedContexts` or `excludedContexts`.
 * @param key - The context key.
 * @returns `true` when listed.
 */
const listsUser = (targets: SegmentTarget[] | null | undefined, key: string): boolean =>
  (targets ?? []).some((target) => isUserKind(target.contextKind) && lists(target.values, key))

/**
 * Whether one clause matches the context.
 *
 * @param clause - The clause.
 * @param context - The context.
 * @param payload - The polled payload, for segments.
 * @param visiting - Segments being evaluated, to stop a segment that refers to itself.
 * @returns `true` when the clause matches.
 */
const clauseMatches = (
  clause: Clause,
  context: EvaluationContext,
  payload: SdkPayload,
  visiting: ReadonlySet<string>,
): boolean => {
  const values = clause.values ?? []
  if (clause.op === 'segmentMatch') {
    const inSegment = values.some(
      (value) => typeof value === 'string' && segmentContains(value, context, payload, visiting),
    )
    return clause.negate ? !inSegment : inSegment
  }
  const operator = clause.op === undefined ? undefined : OPERATORS.get(clause.op)
  if (!operator || typeof clause.attribute !== 'string') return false
  // A clause about another context kind cannot match: the check carries one
  // `user` context. (A `kind` clause asks which kinds the check carries.)
  if (clause.attribute !== 'kind' && !isUserKind(clause.contextKind)) return false
  const actual = attributeValue(context, clause.attribute, isAttributeReference(clause.contextKind))
  // A missing attribute never matches — not even a negated clause.
  if (actual === undefined || actual === null) return false
  const candidates: unknown[] = Array.isArray(actual) ? actual : [actual]
  const matched = candidates.some((candidate) =>
    values.some((expected) => operator(candidate, expected)),
  )
  return clause.negate ? !matched : matched
}

/**
 * Whether one segment rule includes the context.
 *
 * @param segmentKey - The segment's key.
 * @param segment - The segment.
 * @param rule - The rule.
 * @param context - The context.
 * @param payload - The polled payload.
 * @param visiting - Segments being evaluated, this one included.
 * @returns `true` when the rule's clauses match and the context falls in its percentage.
 */
const segmentRuleMatches = (
  segmentKey: string,
  segment: SdkSegment,
  rule: SegmentRule,
  context: EvaluationContext,
  payload: SdkPayload,
  visiting: ReadonlySet<string>,
): boolean => {
  const clauses = rule.clauses ?? []
  if (!clauses.every((clause) => clauseMatches(clause, context, payload, visiting))) return false
  if (typeof rule.weight !== 'number') return true
  const bucket = bucketOf(
    context,
    `${segmentKey}.${segment.salt ?? ''}`,
    rule.bucketBy,
    rule.rolloutContextKind,
  )
  return bucket < rule.weight / ROLLOUT_TOTAL
}

/**
 * Whether the context is in a segment.
 *
 * @param segmentKey - The segment's key.
 * @param context - The context.
 * @param payload - The polled payload.
 * @param visiting - Segments being evaluated.
 * @returns `true` when the segment includes the context. An unknown, deleted or big segment includes no one.
 * @throws {MalformedFlagError} When the segment refers to itself.
 */
function segmentContains(
  segmentKey: string,
  context: EvaluationContext,
  payload: SdkPayload,
  visiting: ReadonlySet<string>,
): boolean {
  const segment = Object.hasOwn(payload.segments, segmentKey)
    ? payload.segments[segmentKey]
    : undefined
  if (!segment || segment.deleted || segment.unbounded) return false
  if (visiting.has(segmentKey)) {
    throw new MalformedFlagError(`Segment "${segmentKey}" refers to itself`)
  }
  if (context.key !== undefined) {
    if (lists(segment.included, context.key) || listsUser(segment.includedContexts, context.key)) {
      return true
    }
    if (lists(segment.excluded, context.key) || listsUser(segment.excludedContexts, context.key)) {
      return false
    }
  }
  const nested = new Set(visiting).add(segmentKey)
  return (segment.rules ?? []).some((rule) =>
    segmentRuleMatches(segmentKey, segment, rule, context, payload, nested),
  )
}

/**
 * Finds a live flag in the payload.
 *
 * @param payload - The polled payload.
 * @param key - The flag key.
 * @returns The flag, or `undefined` when there is none (or it was deleted).
 */
const findFlag = (payload: SdkPayload, key: string): SdkFlag | undefined => {
  const flag = Object.hasOwn(payload.flags, key) ? payload.flags[key] : undefined
  return flag && !flag.deleted ? flag : undefined
}

/**
 * Finds the variation an individual target gives the context.
 *
 * @param flag - The flag.
 * @param context - The context.
 * @returns The variation index, or `null` when the context is not targeted.
 */
const targetedVariation = (flag: SdkFlag, context: EvaluationContext): number | null => {
  const key = context.key
  if (key === undefined) return null
  const userTargets = flag.targets ?? []
  const contextTargets = flag.contextTargets ?? []
  if (contextTargets.length === 0) {
    const target = userTargets.find((candidate) => lists(candidate.values, key))
    return typeof target?.variation === 'number' ? target.variation : null
  }
  // `contextTargets` fixes the order. A `user` entry is a placeholder whose
  // keys live in the `targets` entry of the same variation.
  for (const target of contextTargets) {
    if (!isUserKind(target.contextKind) || typeof target.variation !== 'number') continue
    const legacy = userTargets.find((candidate) => candidate.variation === target.variation)
    if (lists(target.values, key) || lists(legacy?.values, key)) return target.variation
  }
  return null
}

/**
 * Resolves what a rule or the fallthrough serves the context.
 *
 * @param flagKey - The flag's key.
 * @param flag - The flag.
 * @param serve - The rule or fallthrough.
 * @param context - The context.
 * @returns The variation index.
 * @throws {MalformedFlagError} When it names neither a variation nor a usable rollout.
 */
const servedVariation = (
  flagKey: string,
  flag: SdkFlag,
  serve: VariationOrRollout,
  context: EvaluationContext,
): number => {
  if (typeof serve.variation === 'number') return serve.variation
  const rollout = serve.rollout
  const slices = rollout?.variations ?? []
  if (!rollout || slices.length === 0) {
    throw new MalformedFlagError(`Flag "${flagKey}" has a rule that serves nothing`)
  }
  const hashPrefix =
    typeof rollout.seed === 'number' ? String(rollout.seed) : `${flagKey}.${flag.salt ?? ''}`
  // An experiment always buckets by key.
  const bucketBy = rollout.kind === 'experiment' ? undefined : rollout.bucketBy
  const bucket = bucketOf(context, hashPrefix, bucketBy, rollout.contextKind)
  let reached = 0
  // When rounding leaves the bucket past the last slice, the last slice serves.
  let served = slices[slices.length - 1].variation
  for (const slice of slices) {
    reached += (slice.weight ?? 0) / ROLLOUT_TOTAL
    if (bucket < reached) {
      served = slice.variation
      break
    }
  }
  if (typeof served !== 'number') {
    throw new MalformedFlagError(`Flag "${flagKey}" has a rollout slice with no variation`)
  }
  return served
}

/**
 * Whether a prerequisite holds: the other flag is on and serves the context
 * the required variation.
 *
 * @param prerequisite - The prerequisite.
 * @param context - The context.
 * @param payload - The polled payload.
 * @param visiting - Flags being evaluated, the dependent flag included.
 * @returns `true` when it holds. A prerequisite on an unknown flag fails.
 * @throws {MalformedFlagError} When the prerequisites form a cycle.
 */
const prerequisiteHolds = (
  prerequisite: Prerequisite,
  context: EvaluationContext,
  payload: SdkPayload,
  visiting: ReadonlySet<string>,
): boolean => {
  const key = prerequisite.key
  const required = typeof key === 'string' ? findFlag(payload, key) : undefined
  if (typeof key !== 'string' || !required) return false
  if (visiting.has(key)) {
    throw new MalformedFlagError(`Flag "${key}" is its own prerequisite`)
  }
  const served = selectVariation(key, required, context, payload, visiting)
  return required.on === true && served === prerequisite.variation
}

/**
 * Chooses the variation a flag serves the context.
 *
 * @param flagKey - The flag's key.
 * @param flag - The flag.
 * @param context - The context.
 * @param payload - The polled payload.
 * @param visiting - Flags being evaluated, to stop a prerequisite cycle.
 * @returns The variation index, or `null` when the flag is off and has no off variation.
 * @throws {MalformedFlagError} When the flag cannot be evaluated.
 */
function selectVariation(
  flagKey: string,
  flag: SdkFlag,
  context: EvaluationContext,
  payload: SdkPayload,
  visiting: ReadonlySet<string>,
): number | null {
  const off = typeof flag.offVariation === 'number' ? flag.offVariation : null
  if (flag.on !== true) return off
  const nested = new Set(visiting).add(flagKey)
  for (const prerequisite of flag.prerequisites ?? []) {
    if (!prerequisiteHolds(prerequisite, context, payload, nested)) return off
  }
  const targeted = targetedVariation(flag, context)
  if (targeted !== null) return targeted
  for (const rule of flag.rules ?? []) {
    const clauses = rule.clauses ?? []
    if (clauses.every((clause) => clauseMatches(clause, context, payload, new Set()))) {
      return servedVariation(flagKey, flag, rule, context)
    }
  }
  return servedVariation(flagKey, flag, flag.fallthrough ?? {}, context)
}

/**
 * Whether the polled payload has a live flag with this key.
 *
 * @param payload - The polled payload.
 * @param flagKey - The flag key.
 * @returns `true` when the flag exists.
 */
export const hasFlag = (payload: SdkPayload, flagKey: string): boolean =>
  findFlag(payload, flagKey) !== undefined

/**
 * Evaluates a flag for a context and returns the value it serves.
 *
 * @param flagKey - The flag key.
 * @param payload - The polled payload.
 * @param context - The core evaluation context; absent means an anonymous check.
 * @returns The served variation's value, or `undefined` when the flag does not exist, is off with no off variation, or cannot be evaluated.
 */
export const evaluateFlag = (
  flagKey: string,
  payload: SdkPayload,
  context?: FlagContext,
): unknown => {
  const flag = findFlag(payload, flagKey)
  if (!flag) return undefined
  const attributes = context?.attributes
  const evaluationContext: EvaluationContext = {
    key: context?.userId ? context.userId : undefined,
    attributes: isPlainObject(attributes) ? attributes : {},
  }
  let index: number | null
  try {
    index = selectVariation(flagKey, flag, evaluationContext, payload, new Set())
  } catch (error) {
    if (error instanceof MalformedFlagError) return undefined
    throw error
  }
  const variations = flag.variations ?? []
  return index !== null && Number.isInteger(index) && index >= 0 && index < variations.length
    ? variations[index]
    : undefined
}

/**
 * Whether a flag serves the context the boolean `true`.
 *
 * @param flagKey - The flag key.
 * @param payload - The polled payload.
 * @param context - The core evaluation context.
 * @returns `true` only when the served value is exactly `true`; a string, number or JSON variation is not "enabled".
 */
export const isFlagEnabled = (
  flagKey: string,
  payload: SdkPayload,
  context?: FlagContext,
): boolean => evaluateFlag(flagKey, payload, context) === true

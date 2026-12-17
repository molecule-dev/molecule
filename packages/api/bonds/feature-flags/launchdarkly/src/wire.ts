/**
 * The LaunchDarkly wire shapes this bond reads: the server-side SDK polling
 * payload (`GET /sdk/latest-all`) and the REST API v2 flag representation.
 *
 * Internal — not part of the package's public API. Every field is optional
 * and every list may be `null`, because these describe JSON from the network:
 * the code that reads them never assumes a field is present.
 *
 * @module
 */

/** One condition of a targeting rule: `attribute` `op` any of `values`. */
export interface Clause {
  /** The context attribute, or an attribute reference (`/address/city`) when `contextKind` is set. */
  attribute?: string
  /** The operator: `in`, `startsWith`, `greaterThan`, `segmentMatch`, … */
  op?: string
  /** The values to compare against; the clause matches when any one matches. */
  values?: unknown[] | null
  /** Whether the result is inverted. */
  negate?: boolean
  /** The kind of context the clause reads. Absent means `user`. */
  contextKind?: string
}

/** One slice of a percentage rollout. */
export interface WeightedVariation {
  /** Index of the variation this slice serves. */
  variation?: number
  /** Size of the slice in thousandths of a percent (0–100000). */
  weight?: number
}

/** A percentage rollout over a flag's variations. */
export interface Rollout {
  /** The slices, in bucket order. */
  variations?: WeightedVariation[] | null
  /** The attribute whose value is hashed into a bucket. Absent means `key`. */
  bucketBy?: string
  /** The kind of context that is bucketed. Absent means `user`. */
  contextKind?: string
  /** `experiment` for an experiment allocation (SDK payload). */
  kind?: string
  /** When set, replaces the flag key and salt in the bucket hash. */
  seed?: number | null
  /** Present on an experiment rollout (REST API). */
  experimentAllocation?: unknown
}

/** What a rule or the fallthrough serves: one variation, or a rollout. */
export interface VariationOrRollout {
  /** Index of the variation to serve. */
  variation?: number | null
  /** The rollout to serve when no single variation is set. */
  rollout?: Rollout | null
}

/** A targeting rule: every clause must match for it to serve. */
export interface FlagRuleEntry extends VariationOrRollout {
  /** The rule's conditions, AND-combined. */
  clauses?: Clause[] | null
  /** Whether the rule is switched off (REST API only). */
  disabled?: boolean
}

/** Individual targets: context keys that always get one variation. */
export interface Target {
  /** The targeted context keys. */
  values?: string[] | null
  /** Index of the variation they get. */
  variation?: number
  /** The kind of context targeted. Absent means `user`. */
  contextKind?: string
}

/** A flag that must serve a given variation before this one is evaluated. */
export interface Prerequisite {
  /** Key of the prerequisite flag. */
  key?: string
  /** Index of the variation the prerequisite must serve. */
  variation?: number
}

/** A flag as the SDK polling endpoint delivers it (one environment). */
export interface SdkFlag {
  /** The flag key. */
  key?: string
  /** Whether targeting is on. Off serves `offVariation`. */
  on?: boolean
  /** Salt mixed into the rollout bucket hash. */
  salt?: string
  /** The values the flag can serve. */
  variations?: unknown[] | null
  /** Index of the variation served while targeting is off. */
  offVariation?: number | null
  /** What is served when no target or rule matches. */
  fallthrough?: VariationOrRollout | null
  /** Flags that must serve a given variation first. */
  prerequisites?: Prerequisite[] | null
  /** Individual `user` targets. */
  targets?: Target[] | null
  /** Individual targets per context kind, in evaluation order. */
  contextTargets?: Target[] | null
  /** Targeting rules, first match wins. */
  rules?: FlagRuleEntry[] | null
  /** Whether this entry is a tombstone for a deleted flag. */
  deleted?: boolean
}

/** Context keys a segment includes or excludes, for one context kind. */
export interface SegmentTarget {
  /** The kind of context. Absent means `user`. */
  contextKind?: string
  /** The context keys. */
  values?: string[] | null
}

/** A segment rule: matching clauses, optionally limited to a percentage. */
export interface SegmentRule {
  /** The rule's conditions, AND-combined. */
  clauses?: Clause[] | null
  /** Share of matching contexts included, in thousandths of a percent. Absent means all. */
  weight?: number | null
  /** The attribute whose value is hashed into a bucket. Absent means `key`. */
  bucketBy?: string
  /** The kind of context that is bucketed. Absent means `user`. */
  rolloutContextKind?: string
}

/** A segment as the SDK polling endpoint delivers it. */
export interface SdkSegment {
  /** The segment key. */
  key?: string
  /** `user` keys that are always in the segment. */
  included?: string[] | null
  /** `user` keys that are never in the segment (unless included). */
  excluded?: string[] | null
  /** Included keys per context kind. */
  includedContexts?: SegmentTarget[] | null
  /** Excluded keys per context kind. */
  excludedContexts?: SegmentTarget[] | null
  /** Salt mixed into the rule bucket hash. */
  salt?: string
  /** Segment rules, any match includes the context. */
  rules?: SegmentRule[] | null
  /** Whether membership lives in an external big-segment store. */
  unbounded?: boolean
  /** Whether this entry is a tombstone for a deleted segment. */
  deleted?: boolean
}

/** Everything the SDK polling endpoint returns for one environment. */
export interface SdkPayload {
  /** Every flag, by key. */
  flags: Record<string, SdkFlag>
  /** Every segment, by key. */
  segments: Record<string, SdkSegment>
}

/** One variation of a flag in the REST API. */
export interface ApiVariation {
  /** The variation's id, used by semantic patch instructions. */
  _id?: string
  /** The value the variation serves. */
  value?: unknown
}

/** A flag's configuration in one environment (REST API). */
export interface ApiEnvironment {
  /** Whether targeting is on. */
  on?: boolean
  /** When this environment's configuration last changed (Unix ms). */
  lastModified?: number
  /** Index of the variation served while targeting is off. */
  offVariation?: number | null
  /** What is served when no target or rule matches. */
  fallthrough?: VariationOrRollout | null
  /** Targeting rules, first match wins. */
  rules?: FlagRuleEntry[] | null
}

/** A flag in the REST API. */
export interface ApiFlag {
  /** The flag key. */
  key?: string
  /** The flag's description; empty when none was set. */
  description?: string
  /** When the flag was created (Unix ms). */
  creationDate?: number
  /** Whether the flag is archived (no longer served to SDKs). */
  archived?: boolean
  /** The values the flag can serve. */
  variations?: ApiVariation[] | null
  /** Per-environment configuration, by environment key. */
  environments?: Record<string, ApiEnvironment> | null
}

/** One instruction of a semantic patch, e.g. `{ kind: 'turnFlagOn' }`. */
export interface SemanticInstruction {
  /** The instruction name. */
  kind: string
  /** The instruction's parameters. */
  [parameter: string]: unknown
}

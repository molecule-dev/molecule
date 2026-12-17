/**
 * Type definitions for the PostHog feature flags provider.
 *
 * @module
 */

import type { FeatureFlagProvider, FlagContext } from '@molecule/api-feature-flags'

/**
 * Which runtime PostHog treats an evaluation as. A flag whose own runtime is
 * `server` or `client` is only evaluated for a matching request; `all` turns
 * the runtime filter off.
 */
export type PostHogEvaluationRuntime = 'server' | 'client' | 'all'

/**
 * Configuration options for the PostHog feature flags provider.
 */
export interface PostHogFlagConfig {
  /**
   * The PostHog project ID used by `getFlag`, `getAllFlags`, `setFlag` and
   * `deleteFlag`. Falls back to the `POSTHOG_PROJECT_ID` env var.
   */
  projectId?: string

  /**
   * The `distinct_id` evaluated when a check carries no `context.userId`.
   *
   * @default 'anonymous'
   */
  anonymousDistinctId?: string

  /**
   * How long one user's evaluated flags are reused, in milliseconds. Every
   * flag check for the same user and attributes inside this window shares one
   * PostHog request. `0` turns the cache off.
   *
   * @default 30000
   */
  cacheTtlMs?: number

  /**
   * How long one flag evaluation request may take, in milliseconds.
   *
   * @default 3000
   */
  timeoutMs?: number

  /**
   * The runtime sent with every evaluation.
   *
   * @default 'server'
   */
  evaluationRuntime?: PostHogEvaluationRuntime

  /**
   * Evaluation context tags sent with every evaluation. PostHog then returns
   * only flags that carry one of these tags, plus flags with no tags.
   */
  evaluationContexts?: string[]
}

/**
 * One flag evaluation request for the PostHog `/flags` endpoint.
 */
export interface PostHogEvaluationRequest {
  /** The user (or device) the flags are evaluated for. */
  distinctId: string

  /** Person properties to evaluate with, overriding the values PostHog has stored. */
  personProperties?: Record<string, unknown>

  /** Group memberships for group-based flags, as group type to group key. */
  groups?: Record<string, string>

  /** Group properties to evaluate with, keyed by group type. */
  groupProperties?: Record<string, Record<string, unknown>>

  /** Evaluate only these flag keys. Omit to evaluate every flag. */
  flagKeys?: string[]

  /** Evaluation context tags; see `PostHogFlagConfig.evaluationContexts`. */
  evaluationContexts?: string[]

  /** The runtime to evaluate as. Defaults to `'server'`. */
  evaluationRuntime?: PostHogEvaluationRuntime

  /** How long the request may take, in milliseconds. Defaults to 3000. */
  timeoutMs?: number
}

/**
 * One evaluated flag, normalized from the PostHog `/flags` response.
 */
export interface PostHogFlagEvaluation {
  /** The flag key. */
  key: string

  /** Whether the flag is on for the evaluated user. */
  enabled: boolean

  /** The variant key, for a multivariate flag that is on. */
  variant?: string

  /** The flag's payload for the matched value, JSON-decoded when PostHog sent a JSON string. */
  payload?: unknown

  /** PostHog's reason code for the result (e.g. `condition_match`, `no_condition_match`). */
  reason?: string
}

/**
 * The normalized result of one PostHog `/flags` request.
 */
export interface PostHogEvaluationResult {
  /** Every evaluated flag, keyed by flag key. */
  flags: Record<string, PostHogFlagEvaluation>

  /** `true` when PostHog could not compute some flags; those flags are missing or off. */
  errorsWhileComputingFlags: boolean

  /** `true` when the organization is over its feature flag quota; `flags` is then empty. */
  quotaLimited: boolean

  /** PostHog's id for the request, when it sent one. */
  requestId?: string
}

/**
 * One property condition inside a PostHog release condition.
 */
export interface PostHogPropertyFilter {
  /** The property key. */
  key: string

  /** The value compared against; a list means "any of" for `exact` and "none of" for `is_not`. */
  value?: unknown

  /** PostHog's operator (`exact`, `is_not`, `gt`, `lt`, …). Missing or `null` means `exact`. */
  operator?: string | null

  /** The property type (`person`, `cohort`, `group` or `flag`). */
  type?: string
}

/**
 * One PostHog release condition: property conditions plus a rollout percentage.
 */
export interface PostHogConditionGroup {
  /** Property conditions; a user must match all of them. */
  properties?: PostHogPropertyFilter[] | null

  /** Share of matching users who get the flag, 0–100. `null` means everyone. */
  rollout_percentage?: number | null

  /** A variant every matching user is forced into, for multivariate flags. */
  variant?: string | null
}

/**
 * The `filters` document of a PostHog flag. Keys this bond does not model
 * (`multivariate`, `payloads`, `aggregation_group_type_index`, …) are kept as
 * they are when a flag is updated.
 */
export interface PostHogFlagFilters {
  /** The release conditions; a user gets the flag when any one of them matches. */
  groups?: PostHogConditionGroup[]

  /** Every other key of the document. */
  [key: string]: unknown
}

/**
 * A flag definition as the PostHog REST API returns it.
 */
export interface PostHogFlagDefinition {
  /** PostHog's numeric id for the flag. */
  id: number

  /** The flag key. */
  key: string

  /** The flag's description. PostHog names this field `name`. */
  name: string

  /** Whether the flag is switched on. */
  active: boolean

  /** Whether the flag is soft-deleted. */
  deleted: boolean

  /** The flag's targeting document. */
  filters: PostHogFlagFilters

  /** The flag's write counter, sent back on an update so a concurrent edit is refused. */
  version: number | null

  /** ISO timestamp of creation. */
  created_at: string

  /** ISO timestamp of the last change, when PostHog has one. */
  updated_at: string | null
}

/**
 * The fields this bond writes when it creates or updates a PostHog flag.
 */
export interface PostHogFlagWrite {
  /** The flag key (create only). */
  key?: string

  /** The flag's description. */
  name?: string

  /** Whether the flag is switched on. */
  active?: boolean

  /** `true` soft-deletes the flag. */
  deleted?: boolean

  /** The targeting document. Left out, the flag's targeting is not touched. */
  filters?: PostHogFlagFilters

  /** The `version` read from the flag, so PostHog refuses the write after a concurrent edit. */
  version?: number
}

/**
 * The JSON body of a PostHog error response.
 */
export interface PostHogErrorBody {
  /** The error family (e.g. `authentication_error`, `validation_error`). */
  type?: string

  /** The machine-readable error code (e.g. `authentication_failed`, `permission_denied`). */
  code?: string

  /** The human-readable message. */
  detail?: string

  /** The request field the error is about, when there is one. */
  attr?: string | null
}

/**
 * Options that pick the PostHog project a management call targets.
 */
export interface PostHogProjectOptions {
  /** The project ID. Falls back to the `POSTHOG_PROJECT_ID` env var. */
  projectId?: string
}

/**
 * The PostHog HTTP client: flag evaluation with the project API key, and flag
 * definitions with a personal API key.
 */
export interface PostHogClient {
  /**
   * Evaluates flags for one user.
   *
   * @param request - Who to evaluate for, and with which properties.
   * @returns Every evaluated flag plus PostHog's degradation markers.
   */
  evaluate(request: PostHogEvaluationRequest): Promise<PostHogEvaluationResult>

  /**
   * Lists the project's flag definitions, leaving out deleted flags.
   *
   * @param options - The project, and an optional `key` to look up one flag.
   * @returns The matching definitions.
   */
  listFlags(options?: PostHogProjectOptions & { key?: string }): Promise<PostHogFlagDefinition[]>

  /**
   * Creates a flag.
   *
   * @param flag - The fields of the new flag.
   * @param options - The project.
   * @returns The created definition.
   */
  createFlag(
    flag: PostHogFlagWrite,
    options?: PostHogProjectOptions,
  ): Promise<PostHogFlagDefinition>

  /**
   * Updates a flag by its numeric id.
   *
   * @param id - PostHog's id for the flag.
   * @param changes - The fields to change.
   * @param options - The project.
   * @returns The updated definition.
   */
  updateFlag(
    id: number,
    changes: PostHogFlagWrite,
    options?: PostHogProjectOptions,
  ): Promise<PostHogFlagDefinition>
}

/**
 * The PostHog provider: the core `FeatureFlagProvider` plus variant and
 * payload evaluation, which the core interface has no slot for.
 */
export interface PostHogFeatureFlagProvider extends FeatureFlagProvider {
  /**
   * Evaluates one flag, returning its variant and payload as well as whether
   * it is on. An unknown flag comes back as `{ key, enabled: false }`.
   *
   * @param flag - The flag key.
   * @param context - Optional evaluation context with user and attributes.
   * @returns The flag's evaluation for the given context.
   */
  evaluate(flag: string, context?: FlagContext): Promise<PostHogFlagEvaluation>

  /**
   * Evaluates every flag for a context, with variants and payloads.
   *
   * @param context - Optional evaluation context with user and attributes.
   * @returns Every evaluated flag, keyed by flag key.
   */
  evaluateAll(context?: FlagContext): Promise<Record<string, PostHogFlagEvaluation>>
}

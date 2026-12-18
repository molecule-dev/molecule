/**
 * Framework-agnostic loader for the AI model catalog.
 *
 * Fetches `GET /ai/models` via an injected HttpClient and returns the list of
 * available models. Caller (e.g. a React hook) is responsible for caching.
 *
 * @module
 */

import type { HttpClient } from '@molecule/app-http'

import type { AppModelDefinition, AppModeModelDefaults, ListAIModelsResponse } from './types.js'

/**
 * The full `GET /ai/models` payload: the model list plus (on servers that
 * compute them) the per-mode default model ids for the requester's tier.
 */
export interface AIModelCatalog {
  /** The list of models available to the current session. */
  models: AppModelDefinition[]
  /** Per-mode server default model ids, when the server provides them. */
  defaults?: AppModeModelDefaults
}

/**
 * Fetches the AI model catalog from the API — the model list plus the server's
 * per-mode default model ids (when provided).
 *
 * @param http - HTTP client bonded by the host app.
 * @param path - Endpoint path, defaults to `'/ai/models'` (the http client supplies the base URL).
 * @param projectId - Optional project scope. When set, servers that support
 *   per-project custom ("bring your own AI") models append them to the
 *   catalog, flagged `provider: 'custom'`; servers that ignore the query param
 *   return the unscoped catalog unchanged.
 * @returns The catalog: models plus optional per-mode defaults.
 */
export async function loadAIModelCatalog(
  http: HttpClient,
  path = '/ai/models',
  projectId?: string,
): Promise<AIModelCatalog> {
  const url = projectId ? `${path}?projectId=${encodeURIComponent(projectId)}` : path
  const response = await http.get<ListAIModelsResponse>(url)
  return { models: response.data.models, defaults: response.data.defaults }
}

/**
 * Fetches the AI model catalog from the API and returns the models array.
 * Thin back-compat wrapper over {@link loadAIModelCatalog} for callers that
 * don't need the per-mode defaults.
 *
 * @param http - HTTP client bonded by the host app.
 * @param path - Endpoint path, defaults to `'/ai/models'` (the http client supplies the base URL).
 * @param projectId - Optional project scope (see {@link loadAIModelCatalog}).
 * @returns The list of models available to the current session.
 */
export async function loadAIModels(
  http: HttpClient,
  path = '/ai/models',
  projectId?: string,
): Promise<AppModelDefinition[]> {
  return (await loadAIModelCatalog(http, path, projectId)).models
}

/**
 * Whether a model may be offered in the picker: neither `disabled` (retired by
 * the provider) nor `supersededBy` a newer generation of its own family. The
 * single predicate every picker helper here uses, mirroring the server-side
 * `isSelectableModel`.
 *
 * @param model - Model to check (only the two flags are read).
 * @returns `true` when the model may be listed and chosen.
 */
export function isSelectableModel(
  model: Pick<AppModelDefinition, 'disabled' | 'supersededBy'>,
): boolean {
  return !model.disabled && !model.supersededBy
}

/**
 * Returns the free-tier model from a list, or `undefined` if none is marked.
 * Models that are not {@link isSelectableModel} are ignored — a retired or
 * superseded model is never picked as the free-tier default even if it still
 * carries the flag.
 *
 * @param models - Loaded model catalog.
 * @returns The single selectable model with `freeTier: true`, or `undefined`.
 */
export function pickFreeTierModel(
  models: readonly AppModelDefinition[],
): AppModelDefinition | undefined {
  return models.find((m) => m.freeTier && isSelectableModel(m))
}

/**
 * Representative token mix of a real agentic turn (~94% prompt-cache reads).
 * Mirrors `AGENTIC_TOKEN_MIX` in `@molecule/api-resource-ai-models` so client
 * cost rankings and free-tier gating match the server's policy identically.
 */
export const AGENTIC_TOKEN_MIX = { cacheRead: 47_000, input: 3_000, output: 800 } as const

/**
 * Representative agentic-turn blended cost for a model in a given region (USD),
 * using off-peak base or region-override rates. Mirrors `modelBlendedCost` on
 * the API catalog resource.
 *
 * @param model - Client model definition.
 * @param region - Optional processing region code (omitted → default region).
 * @returns Blended cost of one representative turn in USD.
 */
export function modelBlendedCost(model: AppModelDefinition, region?: string): number {
  const regions = model.regions ?? ['us']
  const effective = region && regions.includes(region) ? region : (regions[0] ?? 'us')
  const override = model.regionPricing?.[effective]
  const input = override?.inputPricePerMTok ?? model.inputPricePerMTok
  const output = override?.outputPricePerMTok ?? model.outputPricePerMTok
  const cacheRead = override
    ? (override.cacheReadPricePerMTok ?? override.inputPricePerMTok)
    : model.cacheReadPricePerMTok
  return (
    (AGENTIC_TOKEN_MIX.cacheRead * cacheRead +
      AGENTIC_TOKEN_MIX.input * input +
      AGENTIC_TOKEN_MIX.output * output) /
    1_000_000
  )
}

/**
 * Whether a selectable platform model is eligible for free-tier users at a
 * given processing region: either the catalog's `freeTier: true` default model
 * itself, OR any selectable platform model whose representative agentic-turn
 * blended cost at that region is strictly cheaper than the free-tier default
 * model's default-region cost.
 *
 * Bring-your-own-key (`provider: 'custom'`) models return `false` here (callers
 * exempt custom models separately as user-billed). Models with missing or
 * non-positive prices fail closed (`false`).
 *
 * @param model - Candidate model definition.
 * @param models - Loaded model catalog (supplies the free-tier default ceiling).
 * @param region - Optional processing region code (omitted → model's default region).
 * @returns `true` when free-tier users may select this platform model at that region.
 */
export function isFreeTierModel(
  model: AppModelDefinition,
  models: readonly AppModelDefinition[],
  region?: string,
): boolean {
  if (model.provider === 'custom') return false
  if (!isSelectableModel(model)) return false
  if (model.freeTier === true) return true
  const base = pickFreeTierModel(models)
  if (!base) return false
  const ceiling = modelBlendedCost(base)
  const cost = modelBlendedCost(model, region)
  return (
    Number.isFinite(ceiling) && ceiling > 0 && Number.isFinite(cost) && cost > 0 && cost < ceiling
  )
}

/**
 * Returns `true` when the model is deprecated as of `now`. A model is deprecated
 * if `deprecatedAt` is set and lexicographically `<=` the `now` date (YYYY-MM-DD
 * strings compare as dates). Models with a future `deprecatedAt` are still
 * current — useful for scheduling deprecations.
 *
 * @param model - Model to check.
 * @param now - Today's date as YYYY-MM-DD. Defaults to the current UTC date.
 * @returns `true` if the model is deprecated as of `now`.
 */
export function isDeprecated(
  model: Pick<AppModelDefinition, 'deprecatedAt'>,
  now: string = new Date().toISOString().slice(0, 10),
): boolean {
  return typeof model.deprecatedAt === 'string' && model.deprecatedAt <= now
}

/**
 * Splits a model catalog into current and deprecated entries based on each
 * model's `deprecatedAt` relative to `now`. Order within each partition is
 * preserved. Models that are not {@link isSelectableModel} — `disabled` or
 * superseded by a newer generation — are dropped entirely: they belong in
 * neither partition (the listing already excludes them, and they must not
 * surface in the picker's current or "Older models" section).
 *
 * @param models - Loaded model catalog.
 * @param now - Today's date as YYYY-MM-DD. Defaults to the current UTC date.
 * @returns Object with `current` and `deprecated` arrays.
 */
export function partitionByDeprecation(
  models: readonly AppModelDefinition[],
  now: string = new Date().toISOString().slice(0, 10),
): { current: AppModelDefinition[]; deprecated: AppModelDefinition[] } {
  const current: AppModelDefinition[] = []
  const deprecated: AppModelDefinition[] = []
  for (const model of models) {
    if (!isSelectableModel(model)) continue
    if (isDeprecated(model, now)) deprecated.push(model)
    else current.push(model)
  }
  return { current, deprecated }
}

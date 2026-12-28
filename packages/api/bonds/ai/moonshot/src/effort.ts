/**
 * Which `reasoning_effort` levels a Moonshot request may carry, per model.
 *
 * Shared by the two request paths of {@link MoonshotAIProvider}:
 * `/v1/chat/completions` sends the level as a top-level `reasoning_effort`, and
 * `/v1/responses` (see `responses.ts`) sends it as `reasoning.effort`.
 *
 * Source: the provider's own Model Parameter Reference
 * (https://platform.kimi.ai/docs/api/models-overview) and Reasoning Effort
 * guide (https://platform.kimi.ai/docs/guide/use-reasoning-effort), read
 * 2026-12-28. `kimi-k3`, `kimi-k3.1-pro` and `kimi-k3.1-pro-highspeed` take
 * `low` / `high` / `max`; `kimi-k3.2-flash` (released 2026-12-22) takes five
 * levels, adding `medium` between low and high and `xhigh` between high and
 * max. Every level of both lists was served live on `api.moonshot.ai` on
 * 2026-12-28 (all five on chat completions; the two new ones beside a web
 * search on `/v1/responses`).
 *
 * This is an allow-list, not a pass-through, because the endpoint answers a
 * level a model does not document with HTTP 200 and ignores it (probed live
 * 2026-12-28: `reasoning_effort: "medium"` on kimi-k3.1-pro): the turn would
 * silently run at the upstream default, `max`, which is the slowest and
 * dearest level, instead of the one the caller picked.
 *
 * @module
 */

/** The three K3-series levels every `kimi-k3*` id accepts. */
const K3_EFFORT_LEVELS: readonly string[] = ['low', 'high', 'max']

/** Ids that accept more than {@link K3_EFFORT_LEVELS}, with their full ordered list. */
const K3_EFFORT_LEVELS_BY_ID: Readonly<Record<string, readonly string[]>> = {
  'kimi-k3.2-flash': ['low', 'medium', 'high', 'xhigh', 'max'],
}

/**
 * Whether a model id belongs to the K3 series, whose thinking is always on
 * and whose depth rides `reasoning_effort`.
 *
 * @param model - The CATALOG id (`kimi-k3.2-flash`), not a re-host's mapped id.
 * @returns Whether the id starts with `kimi-k3`.
 */
export function isK3Model(model: string): boolean {
  return model.startsWith('kimi-k3')
}

/**
 * The `reasoning_effort` levels a K3-series model accepts, ascending.
 *
 * @param model - The CATALOG id (`kimi-k3.2-flash`), not a re-host's mapped id.
 * @returns The model's documented levels; the three shared K3 levels for any
 *   `kimi-k3*` id not listed in {@link K3_EFFORT_LEVELS_BY_ID}.
 */
export function k3EffortLevels(model: string): readonly string[] {
  return K3_EFFORT_LEVELS_BY_ID[model] ?? K3_EFFORT_LEVELS
}

/**
 * Whether a resolved effort is one the model accepts, i.e. may be sent.
 *
 * @param model - The CATALOG id (`kimi-k3.2-flash`), not a re-host's mapped id.
 * @param effort - The caller's resolved level, when any.
 * @returns Whether `effort` is in the model's list.
 */
export function acceptsEffort(model: string, effort: string | undefined): effort is string {
  return effort !== undefined && k3EffortLevels(model).includes(effort)
}

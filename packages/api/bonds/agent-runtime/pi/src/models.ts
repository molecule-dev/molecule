/**
 * Catalog model ids → Pi's own `provider/id`, and how each Pi provider is reached.
 *
 * Pi's `--model` does FUZZY matching, so a bare id can silently select a
 * different model. The runtime therefore always passes a fully qualified
 * `provider/id`, resolved here, and refuses a bare id it cannot map.
 *
 * Verified 2026-10-03 against `@earendil-works/pi-coding-agent@1.0.0`
 * (`pi --list-models` with `--offline`, i.e. the catalog bundled in the CLI,
 * and each provider's `baseUrl` in the bundle).
 *
 * @module
 */

import type { PiProviderAccess } from './types.js'

/**
 * Pi providers the runtime knows how to credential and allowlist. Keys are
 * Pi's provider names (the part before `/` in a model id).
 */
export const PI_PROVIDERS: Readonly<Record<string, PiProviderAccess>> = {
  anthropic: { keyEnv: 'ANTHROPIC_API_KEY', host: 'api.anthropic.com' },
  openai: { keyEnv: 'OPENAI_API_KEY', host: 'api.openai.com' },
  google: { keyEnv: 'GEMINI_API_KEY', host: 'generativelanguage.googleapis.com' },
  xai: { keyEnv: 'XAI_API_KEY', host: 'api.x.ai' },
  deepseek: { keyEnv: 'DEEPSEEK_API_KEY', host: 'api.deepseek.com' },
  moonshotai: { keyEnv: 'MOONSHOT_API_KEY', host: 'api.moonshot.ai' },
  minimax: { keyEnv: 'MINIMAX_API_KEY', host: 'api.minimax.io' },
  openrouter: { keyEnv: 'OPENROUTER_API_KEY', host: 'openrouter.ai' },
}

/**
 * molecule catalog model id → Pi `provider/id`, for every catalog model Pi
 * 1.0.0 serves on the provider's own pay-as-you-go API. Catalog models absent
 * here (e.g. Qwen, GLM — Pi reaches those only through coding/token plans)
 * must be passed as a fully qualified Pi id or added via `modelMap`.
 *
 * The workspace gate `verify-model-defaults.mjs` (Pi map check) keeps this
 * complete: every offered catalog model whose provider is in
 * {@link PI_PROVIDERS} has a row here. Before that gate existed four were
 * missing — gemini-4-neon, deepseek-v4-flash, deepseek-v4-flash-vision-exp
 * and kimi-k3.1-pro — and each of them could not run on Pi.
 */
export const DEFAULT_MODEL_MAP: Readonly<Record<string, string>> = {
  'claude-fable-5-2': 'anthropic/claude-fable-5-2',
  'claude-fable-5-1': 'anthropic/claude-fable-5-1',
  'claude-fable-5': 'anthropic/claude-fable-5',
  'claude-opus-5-5': 'anthropic/claude-opus-5-5',
  'claude-opus-5': 'anthropic/claude-opus-5',
  'claude-opus-4-8': 'anthropic/claude-opus-4-8',
  'claude-sonnet-5-5': 'anthropic/claude-sonnet-5-5',
  'claude-sonnet-5': 'anthropic/claude-sonnet-5',
  'claude-opus-4-7': 'anthropic/claude-opus-4-7',
  'claude-opus-4-6': 'anthropic/claude-opus-4-6',
  'claude-sonnet-4-6': 'anthropic/claude-sonnet-4-6',
  // Released after pi 1.0.0's bundled catalog (above); a passthrough row —
  // same anthropic provider/host as the rest of this family, so the runtime
  // can resolve the id without Pi fuzzy-matching a bare string.
  'claude-haiku-5-5': 'anthropic/claude-haiku-5-5',
  'claude-haiku-4-5-20251001': 'anthropic/claude-haiku-4-5-20251001',
  // Released 2026-12-21, after pi 1.0.0's bundled catalog; passthrough rows
  // (see the claude-haiku-5-5 note above).
  'claude-sonnet-5-6': 'anthropic/claude-sonnet-5-6',
  'claude-opus-5-6': 'anthropic/claude-opus-5-6',
  'gpt-6-astra': 'openai/gpt-6-astra',
  'gpt-6.1-sol': 'openai/gpt-6.1-sol',
  // Released after pi 1.0.0's bundled catalog; passthrough row (see
  // claude-haiku-5-5 above).
  'gpt-6.1-terra': 'openai/gpt-6.1-terra',
  // Released after pi 1.0.0's bundled catalog; passthrough rows (see the
  // claude-haiku-5-5 note above). gpt-6.2-sol added 2026-11-18; gpt-6.2-astra
  // had been missing from the catalog add the same day.
  'gpt-6.3-astra': 'openai/gpt-6.3-astra',
  'gpt-6.3-astra-healthcare': 'openai/gpt-6.3-astra-healthcare',
  'gpt-6.2-sol': 'openai/gpt-6.2-sol',
  'gpt-6.2-astra': 'openai/gpt-6.2-astra',
  'gpt-6-sol': 'openai/gpt-6-sol',
  'gpt-6-luna': 'openai/gpt-6-luna',
  'gpt-5.6-sol': 'openai/gpt-5.6-sol',
  'gpt-5.6-terra': 'openai/gpt-5.6-terra',
  'gpt-5.6-luna': 'openai/gpt-5.6-luna',
  'gpt-5.5': 'openai/gpt-5.5',
  'gpt-5.4': 'openai/gpt-5.4',
  'gpt-5.4-mini': 'openai/gpt-5.4-mini',
  // Released after pi 1.0.0's bundled catalog (see the claude-haiku-5-5 note);
  // passthrough rows — same google provider/host as the rows below.
  'gemini-helium': 'google/gemini-helium',
  'gemini-4-hydrogen': 'google/gemini-4-hydrogen',
  'gemini-4-carbon': 'google/gemini-4-carbon',
  'gemini-4-argon': 'google/gemini-4-argon',
  'gemini-4-neon': 'google/gemini-4-neon',
  'gemini-3.8-flash': 'google/gemini-3.8-flash',
  'gemini-3.7-flash': 'google/gemini-3.7-flash',
  'gemini-3.6-flash': 'google/gemini-3.6-flash',
  'gemini-3.5-flash': 'google/gemini-3.5-flash',
  'gemini-3.1-pro-preview': 'google/gemini-3.1-pro-preview',
  'grok-4.7': 'xai/grok-4.7',
  'grok-4.6': 'xai/grok-4.6',
  'grok-4.5': 'xai/grok-4.5',
  'grok-4.3': 'xai/grok-4.3',
  'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
  'deepseek-flash': 'deepseek/deepseek-flash',
  'deepseek-v4-flash': 'deepseek/deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek/deepseek-v4-flash-vision-exp',
  'kimi-k3': 'moonshotai/kimi-k3',
  // Released after pi 1.0.0's bundled catalog; a passthrough row — the
  // moonshotai provider resolves on api.moonshot.ai, where this native id
  // is served (verified on Moonshot's own models page 2026-10-23).
  'kimi-k3.1-pro-highspeed': 'moonshotai/kimi-k3.1-pro-highspeed',
  'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro',
  // Released 2026-12-22, after pi 1.0.0's bundled catalog; a passthrough row
  // like the K3.1 pair above (the id is on Moonshot's own models page, read
  // 2026-12-28).
  'kimi-k3.2-flash': 'moonshotai/kimi-k3.2-flash',
  'kimi-k2.7-code': 'moonshotai/kimi-k2.7-code',
  'kimi-k2.6': 'moonshotai/kimi-k2.6',
  'minimax-m3': 'minimax/MiniMax-M3',
  // Released after pi 1.0.0's bundled catalog; passthrough rows (see the
  // claude-haiku-5-5 note above) — the minimax provider resolves on
  // api.minimax.io, where these native ids are served (MiniMax's
  // text-generation guide, 2026-12-04). minimax-m3.1-flash had been missing
  // from its catalog add on 2026-10-19.
  'minimax-m3.1-flash': 'minimax/MiniMax-M3.1-Flash',
  'minimax-m4': 'minimax/MiniMax-M4',
  'minimax-m2.7': 'minimax/MiniMax-M2.7',
}

/** A model resolved to what the Pi CLI needs. */
export interface ResolvedPiModel {
  /** Pi provider name, e.g. `anthropic`. */
  provider: string
  /** Pi model id within the provider, e.g. `claude-sonnet-5-5`. */
  model: string
  /** The fully qualified `provider/id` passed to `--model`. */
  qualified: string
  /** How the sandbox reaches the provider. */
  access: PiProviderAccess
}

/**
 * Resolve a catalog id or a fully qualified Pi id to the provider, model and
 * credential the run needs.
 *
 * @param id - Catalog id (`claude-sonnet-5-5`) or Pi id (`openrouter/qwen/qwen3-coder`).
 * @param modelMap - Catalog-id map (defaults merged with config).
 * @param providers - Provider access table (defaults merged with config).
 * @returns The resolved model.
 * @throws {Error} When a bare id is not in the map, or the provider is unknown.
 */
export function resolvePiModel(
  id: string,
  modelMap: Readonly<Record<string, string>>,
  providers: Readonly<Record<string, PiProviderAccess>>,
): ResolvedPiModel {
  const qualified = modelMap[id] ?? id
  const slash = qualified.indexOf('/')
  if (slash <= 0 || slash === qualified.length - 1) {
    throw new Error(
      `Model "${id}" has no Pi mapping. Pass a fully qualified Pi id ("provider/id") or add it to the runtime's modelMap — a bare id would be fuzzy-matched by Pi and could select a different model.`,
    )
  }
  const provider = qualified.slice(0, slash)
  const access = providers[provider]
  if (!access) {
    throw new Error(
      `Pi provider "${provider}" (model "${qualified}") is not configured: add it to the runtime's providers with its key env var and API host.`,
    )
  }
  return { provider, model: qualified.slice(slash + 1), qualified, access }
}

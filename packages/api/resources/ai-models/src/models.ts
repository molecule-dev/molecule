/**
 * Available AI models.
 *
 * This is the single source of truth for which models Synthase can use.
 * Server-side code (chat handler, compaction) consumes the full definitions
 * directly; clients receive the `PublicModel` projection from `GET /ai/models`.
 *
 * @module
 */

import type { ModelDefinition } from './types.js'

/**
 * Monday–Friday as UTC weekday numbers, for `peakPricing` windows a provider
 * prices by business day rather than by hour alone.
 */
const WEEKDAYS_UTC = [1, 2, 3, 4, 5]

/**
 * DeepSeek's own sentence defining its peak windows, verbatim (pricing page,
 * re-read 2026-09-23 and 2026-10-20 — unchanged both times). The page stopped
 * server-rendering around 2026-10-20 (its HTML is a Docusaurus app shell; the
 * text lives in the per-route JS chunk), which check-model-freshness now
 * resolves. It warns when the page stops saying exactly this — then the
 * windows and CHINA_PUBLIC_HOLIDAYS need re-reading.
 */
const DEEPSEEK_PEAK_RULE = {
  url: 'https://api-docs.deepseek.com/quick_start/pricing',
  text: 'Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.',
}

/**
 * Every date from `from` to `to` inclusive, as YYYY-MM-DD.
 *
 * @param from - First date (YYYY-MM-DD).
 * @param to - Last date (YYYY-MM-DD).
 * @returns The dates.
 */
function dateRange(from: string, to: string): string[] {
  const out: string[] = []
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000)
    out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

/**
 * Chinese public holidays (the 放假 ranges), for `peakPricing.excludedDatesUtc`
 * on the DeepSeek models: their peak is "01:00 - 04:00 and 06:00 - 10:00 UTC,
 * Monday through Friday, excluding Chinese public holidays" (pricing page,
 * 2026-09-23). Those windows are 09:00–12:00 and 14:00–18:00 Beijing time, so
 * the Beijing holiday date IS the UTC date of every window.
 *
 * Sources — the State Council's notices, 放假 ranges verbatim:
 * - 2026 (国办发明电〔2025〕7号), read 2026-09-23 at
 *   https://www.12371.gov.cn/web/article/web/content_1451614684968525824.html
 * - 2027 (published 2026-11-05), read 2026-11-17 at
 *   https://paper.people.com.cn/rmrb/pc/content/202611/06/content_30189674.html
 *   (People's Daily reproduction of the 新华社 dispatch; cross-checked against
 *   news.ifeng.com/c/8xoAMrtRK7T — all seven clauses and the 2026-11-05 date
 *   identical, and every 放假 weekday annotation matches the 2027 calendar).
 * Make-up working days (调休 weekends) need no entry: the peak is Mon–Fri only.
 *
 * ADD NEXT YEAR'S DATES when the State Council publishes them (each November);
 * check-model-freshness warns 45 days before a year with no dates here.
 */
const CHINA_PUBLIC_HOLIDAYS = [
  ...dateRange('2026-01-01', '2026-01-03'), // 元旦
  ...dateRange('2026-02-15', '2026-02-23'), // 春节
  ...dateRange('2026-04-04', '2026-04-06'), // 清明节
  ...dateRange('2026-05-01', '2026-05-05'), // 劳动节
  ...dateRange('2026-06-19', '2026-06-21'), // 端午节
  ...dateRange('2026-09-25', '2026-09-27'), // 中秋节
  ...dateRange('2026-10-01', '2026-10-07'), // 国庆节
  ...dateRange('2027-01-01', '2027-01-03'), // 元旦
  ...dateRange('2027-02-05', '2027-02-13'), // 春节 (除夕 to 正月初八, 9 days)
  ...dateRange('2027-04-03', '2027-04-05'), // 清明节
  ...dateRange('2027-05-01', '2027-05-05'), // 劳动节
  ...dateRange('2027-06-09', '2027-06-09'), // 端午节 (single day)
  ...dateRange('2027-09-15', '2027-09-15'), // 中秋节 (single day)
  ...dateRange('2027-10-01', '2027-10-07'), // 国庆节
]

/**
 * All available AI models, grouped by provider, ordered from most to least capable.
 *
 * To add or remove a model, edit this array. Both the server-side validation
 * and the public discovery endpoint will update automatically.
 *
 * EVERY entry field that shapes the outbound request (`webSearchToolType`,
 * `supportedEffortLevels`/`defaultEffortLevel`/`effortBudgetTokens`,
 * `maxOutputTokens`, `regions`) must hold for the model's ACTUAL serving
 * host(s) in every region — not just look right in a docs table. The
 * pre-commit hook enforces this with a LIVE Synthase-shaped probe of each
 * added/changed entry (molecule-dev `verify:model-dispatch --staged-catalog`);
 * a value the host rejects fails the whole request for every user
 * (glm-5.3-flash 2026-08-28: a `webSearchToolType` both zhipu hosts reject
 * made every Synthase turn 400/422 while the model itself worked fine).
 *
 * Effort is each model's OWN native value — there is no abstract scale (see
 * {@link ModelDefinition.supportedEffortLevels}):
 * - A model driven by a provider-native effort/level param lists its provider
 *   values verbatim in `supportedEffortLevels` (ascending), with
 *   `defaultEffortLevel` = the provider's default/recommended level for agentic
 *   coding. NO `effortBudgetTokens`.
 * - A model with a controllable token budget but no native level names (e.g.
 *   Claude Haiku 4.5's `budget_tokens`, Qwen's `thinking_budget`) lists
 *   scaled-budget labels (`['4K', '8K', '16K', '32K']`) with `effortBudgetTokens`
 *   mapping each label to the token budget it sends.
 * - A model whose reasoning is fixed (always-on or on/off only, no depth
 *   control) carries `thinkingConfigurable: false` and OMITS both fields —
 *   there is nothing to tune.
 *
 * ONE GENERATION PER FAMILY. When a provider ships a newer generation of a
 * model line, the older entry gets `supersededBy: '<newer id>'` and stops being
 * offered — the picker never shows both `qwen3.7-max` and `qwen3.8-max`. The
 * entry is NEVER deleted: `getModel()` still resolves it so saved selections and
 * historical usage stay priceable, and a persisted id resolves forward to the
 * successor. Supersede only within the same TIER: a cheaper or specialist model
 * with no newer equivalent (`gemini-3.1-pro-preview`, `qwen3-coder-plus`)
 * keeps at most `deprecatedAt`, so every provider keeps a real choice.
 * `__tests__/lookup.test.ts` fails on any two
 * selectable models of one family at different versions that aren't a
 * documented exception.
 *
 * Sources (verified 2026-07-28; OpenAI re-verified 2026-07-31 after the
 * 2026-07-30 GPT-5.6 repricing — cross-check prices against models.dev with
 * `npm run check:model-freshness` from the workspace root):
 * - Web search (`webSearchPricePer1k`, billed per search on top of tokens;
 *   verified 2026-09-25 on each provider's pricing page): Anthropic $10 per
 *   1,000 searches (failed searches are not billed); OpenAI $10 per 1,000
 *   web_search_call items on reasoning models; Google $14 per 1,000 search
 *   queries after 5,000/month free, shared across the account, so not
 *   modeled; Z.ai $0.01 per use, but its search never runs on a Synthase-shaped
 *   request, so GLM entries carry no webSearchToolType.
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/models/overview
 *   + /docs/en/build-with-claude/effort (fable-5-1 / opus-5-5 / sonnet-5-5
 *   current as of 2026-09-29 — see the dated notes below; historically fable-5 / opus-5 / sonnet-5 current;
 *   opus-4-8 superseded by opus-5 at identical pricing but still served — it is
 *   the recommended refusal-fallback model; effort ladder on all three current
 *   models is low|medium|high|xhigh|max; budget_tokens 400s on 4.7+)
 *   (re-verified 2026-08-06: added opus-4-7 — legacy but Active, $5/$25,
 *   cache $0.50/$6.25, 1M ctx / 128K out per the overview + pricing pages;
 *   models.dev first listed it 2026-08-06)
 *   (re-verified 2026-09-01 on /docs/en/about-claude/pricing: sonnet-5's
 *   $2/$10 launch pricing is now the STANDARD price — that page's own note
 *   reads "The previously scheduled increase to $3/$15 per million input/output
 *   tokens on September 1, 2026 will not occur." Catalog moved off the
 *   never-under-charge $3/$15 to $2/$10, cache $0.20/$2.50, and the
 *   KNOWN_DIVERGENCES entry was deleted. Every other Anthropic entry on that
 *   page is unchanged: fable-5 $10/$50 ($1/$12.50), opus-5 / opus-4-8 /
 *   opus-4-7 / opus-4-6 $5/$25 ($0.50/$6.25), sonnet-4-6 $3/$15 ($0.30/$3.75),
 *   haiku-4-5 $1/$5 ($0.10/$1.25).)
 *   (re-verified 2026-09-01 — ADDED claude-fable-5-1, released that day and
 *   listed as "Active (latest)" on /docs/en/models/fable-5-1/overview, which
 *   moves claude-fable-5 to "Legacy models (still available)" → superseded.
 *   Same tier and same $10/$50 as fable-5, 1M ctx / 128K out, adaptive
 *   thinking always on, effort low|medium|high|xhigh|max default high, vision
 *   + tools + caching, reliable knowledge cutoff Jun 2026. The one price that
 *   is NOT the fleet ratio: cache read is $0.25/MTok — the pricing page
 *   footnotes fable-5-1 / mythos-5-1 as 0.025× input where every other model
 *   is 0.1×; cache write is the usual 1.25× ($12.50). Not modeled: the beta
 *   per-message effort / turn-scoped system messages / `display: "updates"`,
 *   and the three fable-5 → fable-5-1 breaking changes (forced tool_choice
 *   any/tool now 400s, thinking blocks are model-bound, editing earlier turns
 *   invalidates them) — Synthase sends tool_choice auto and is append-only,
 *   and the pre-commit dispatch probe covers the entry as sent.)
 *   (verified 2026-09-23 — ADDED claude-opus-5-5, released 2026-09-22 and
 *   listed as "Active (latest)" on /docs/en/models/opus-5-5/overview; the
 *   overview page now lists claude-opus-5 under "Legacy models (still
 *   available)" → superseded, with opus-4-8/4-7/4-6 repointed one hop.
 *   Pricing page: $4/$20, 5m cache write $5, cache hits $0.20 (footnote 2:
 *   0.05× input on Opus 5.5 only), fast mode $8/$40. 1M ctx / 128K out, text +
 *   image input, reliable knowledge cutoff Jun 2026. Effort page: all five
 *   levels, default MEDIUM. What's-new page: thinking always on
 *   (disabled/budget_tokens 400), tool_choice any/tool 400, computer_20251124
 *   400 — Synthase sends none of those. Every other Anthropic price on the
 *   pricing page is unchanged.)
 *   (verified 2026-09-29 — ADDED claude-sonnet-5-5, released 2026-09-28 and
 *   listed as "Active (latest)" on /docs/en/models/sonnet-5-5/overview; the
 *   overview page now lists claude-sonnet-5 under "Legacy models (still
 *   available)" → superseded, with sonnet-4-6 repointed one hop. Pricing
 *   page: $2/$10, 5m cache write $2.50, cache hits $0.20 (standard 0.1×).
 *   1M ctx / 128K out, text + image input, reliable knowledge cutoff Jun
 *   2026. Effort page: all five levels, default high. Model/what's-new
 *   pages: non-default temperature 400, tool_choice any/tool 400,
 *   thinking "disabled" replaced by "between_tools" — Synthase sends none of
 *   those. Every other Anthropic price on the pricing page is unchanged.)
 *   (re-verified 2026-10-08 on /docs/en/about-claude/pricing: sonnet-5-5 cache
 *   hits are $0.10 — footnote 2 prices Opus 5.5 AND Sonnet 5.5 cache hits at
 *   0.05× input — not the $0.20 recorded at its add; catalog corrected. Every
 *   other cataloged Anthropic price on that page is unchanged.)
 *   (verified 2026-10-08 — ADDED claude-haiku-5-5, released 2026-10-07 and
 *   listed "Active (latest)" on /docs/en/models/haiku-5-5/overview, which
 *   moves claude-haiku-4-5 to "Legacy models (still available)" → superseded.
 *   Model page + pricing page: $0.10/$0.50 per MTok for prompts up to 100K
 *   tokens — the first Anthropic model priced BY PROMPT LENGTH (over 100K:
 *   $0.50/$2.50, cache read $0.05, 5m write $0.625 — modeled by
 *   `longContextPricing`; the Gemini/Grok >200K and GPT-6 >272K bands are
 *   NOT) — 5m cache write $0.125, cache
 *   hits $0.01 (standard 0.1×), web search $10/1k. 1M ctx / 128K out, text +
 *   image input, reliable knowledge cutoff Jun 2026. Effort page: all five
 *   levels, default MEDIUM. Model page "Good to know": non-default
 *   temperature/top_p/top_k → 400 (rejectsTemperature). Unlike
 *   opus-5-5/sonnet-5.5, forced tool_choice any/tool still works — the
 *   pricing page's tool-token table carries an any/tool count for it (406)
 *   where those two have none — and thinking {type:"disabled"} is accepted at
 *   high-or-below effort; Synthase sends neither disabled nor a temperature.
 *   Adaptive thinking only, budget_tokens is the legacy path. Every other
 *   Anthropic price on the pricing page is unchanged.)
 *   (verified 2026-12-16 — ADDED claude-fable-5-2, released 2026-11-09 and
 *   listed "Active (latest)" on /docs/en/models/fable-5-2/overview, superseding
 *   claude-fable-5-1 and repointing claude-fable-5 one hop. Pricing page +
 *   overview: $8/$40 per MTok (20% below Fable 5.1), 5m cache write $10
 *   (1.25×), 1h write $16, cache hits $0.20 (0.025× input, same exception as
 *   fable-5-1), fast mode $16/$80 (cache read $0.40, 5m write $20), web search
 *   $10/1k. 1M ctx / 128K out, text + image input, reliable knowledge cutoff
 *   Jun 2026. Adaptive thinking always on, effort low|medium|high|xhigh|max
 *   default high. Forced tool_choice (any/tool) and sampling params
 *   (temperature/top_p/top_k) return 400 (rejectsForcedToolChoice +
 *   rejectsTemperature).)
 *   (verified 2026-12-21 — ADDED claude-sonnet-5-6, released that day and
 *   listed "Active (latest)" on /docs/en/models/sonnet-5-6/overview,
 *   superseding claude-sonnet-5-5 and repointing claude-sonnet-5 and
 *   claude-sonnet-4-6 one hop. Model page + pricing page: $2/$10 per MTok, 5m
 *   cache write $2.50 (1.25×), 1h write $4, cache hits $0.10 (0.05× input,
 *   footnote 2 — the Opus 5.6 / Opus 5.5 / Sonnet 5.5 exception), web search
 *   $10/1k, full 1M context at standard pricing, no fast mode (the fast-mode
 *   table lists Fable 5.2, Opus 5.6, Opus 5.5 and Opus 5 only). 1M ctx / 128K
 *   out, text + image input, reliable knowledge cutoff Oct 2026. Effort page:
 *   all five levels, default MEDIUM — one level below sonnet-5-5's high.
 *   Anthropic's Models API, read live the same day: effort low / medium / high
 *   / xhigh / max, adaptive thinking only (a budget, "disabled" and
 *   "between_tools" all unsupported), image + PDF input, web search + code
 *   execution server tools. Migration guide: temperature/top_p/top_k return
 *   400 (rejectsTemperature) and tool_choice any/tool returns 400
 *   (rejectsForcedToolChoice); thinking cannot be turned off — Synthase sends
 *   none of those. Not modeled: thinking blocks are bound to their
 *   conversation by default (a replayed block after an edited prefix 400s);
 *   the Anthropic bond replays no thinking blocks, so no Synthase request
 *   carries one. Every other cataloged Anthropic price on the pricing page is
 *   unchanged.)
 *   (verified 2026-12-21 — ADDED claude-opus-5-6, released that day and
 *   listed "Active (latest)" on /docs/en/models/opus-5-6/overview, superseding
 *   claude-opus-5-5 and repointing claude-opus-5 and claude-opus-4-8/4-7/4-6
 *   one hop. Model page + pricing page: $4/$20 per MTok — the same prices as
 *   Opus 5.5 — 5m cache write $5 (1.25×), 1h write $8, cache hits $0.20
 *   (0.05× input, footnote 2), web search $10/1k, full 1M context at standard
 *   pricing. 1M ctx / 128K out, text + image input, reliable knowledge cutoff
 *   Oct 2026. Effort page: all five levels, default MEDIUM. NO fast mode on the
 *   Claude API: the fast-mode table prices Opus 5.6 at $8/$40 "on Claude Models
 *   on Google Cloud (Anthropic managed)", and the availability table lists it
 *   under the two Google Cloud hosts only — not under Claude API, where Opus
 *   5.5 is listed. Anthropic's Models API, read live the same day: effort low /
 *   medium / high / xhigh / max, adaptive thinking only ("enabled", "disabled"
 *   and "between_tools" all unsupported), image + PDF input, web search + code
 *   execution server tools, 1,000,000 in / 128,000 out. Messages API, probed
 *   live the same day: tool_choice any and tool both 400 `tool_choice: type
 *   "tool" and "any" are not supported for this model.` (rejectsForcedToolChoice),
 *   temperature 400 "`temperature` is deprecated for this model."
 *   (rejectsTemperature), `speed: "fast"` 400 "'claude-opus-5-6' does not
 *   support the `speed` parameter", and "disabled" / a thinking budget both
 *   400 — Synthase sends none of those. New on this model: a request needs
 *   30-day data retention (a 400 otherwise) — the platform's account is served
 *   — and thinking blocks are bound to their conversation by default, which
 *   never reaches Synthase: the Anthropic bond replays none, and the tool
 *   loop's second request (a tool_use replayed beside a tool_result) is
 *   served, as on opus-5-5. Every other cataloged Anthropic price on the
 *   pricing page is unchanged.)
 * - OpenAI: https://developers.openai.com/api/docs/pricing (GPT-5.6 family GA
 *   2026-07-09; REPRICED 2026-07-30: -luna cut 80% to $0.20/$1.20, -terra cut
 *   20% to $2/$12, -sol unchanged $5/$30; cache read 0.1× input; gpt-5.5/
 *   gpt-5.4 still listed as current; long-context 2× variants exist upstream —
 *   not modeled, same as the Gemini/Grok tiers; Sol "Fast mode" 2.5× speed at
 *   2× price announced 2026-07-30 — not yet modeled)
 *   (re-verified 2026-08-25: -sol on a >20% PROMO at $4/$20 (cache read $0.40,
 *   cache write $5) since 2026-08-22, footnoted on that page as "available at
 *   least through November 21, 2026" — catalog holds LIST $5/$30 so metering
 *   never under-charges when it lapses, per KNOWN_DIVERGENCES; -terra and
 *   -luna unchanged and matching the page; cache-read 0.1× and cache-write
 *   1.25× are now published first-party for all three tiers)
 *   (re-verified 2026-09-21 on the pricing page: every cataloged OpenAI entry
 *   is unchanged, and the -sol promo footnote still reads "available at least
 *   through November 21, 2026". gpt-6-astra (released 2026-09-04) is listed at
 *   $10/$50, cached input $1, cache writes $12.50 — and, like the Gemini/Grok
 *   tiers, a long-context band above 272K prompt tokens that reprices the WHOLE
 *   request ($20/$75, cached $2, cache writes $25): 2× input/cache, 1.5×
 *   output. The catalog's price fields are flat per-MTok rates with no
 *   context-band dimension, so that band is NOT modeled, exactly as the
 *   >200K tiers above are not. Astra was withheld at the time: it could not serve a
 *   tool-carrying request on /v1/chat/completions.)
 *   (re-verified 2026-09-24 on the gpt-6-astra model page: ADDED gpt-6-astra
 *   ($10/$50, cached $1, cache writes $12.50; 1.05M ctx / 128K out; image
 *   input; knowledge cutoff Apr 30 2026; effort low|medium|high|xhigh|max),
 *   now that the bond calls /v1/responses.)
 *   (re-verified 2026-09-23: ADDED gpt-6-sol ($2/$10, cached $0.20, cache
 *   writes $2.50) and gpt-6-luna ($0.10/$0.50, cached $0.01, cache writes
 *   $0.125), released 2026-09-22 — both with the same unmodeled >272K band,
 *   1.05M ctx / 128K out, image input, knowledge cutoff Apr 20 / May 18 2026
 *   per their model pages. Unlike astra they serve tool-carrying requests on
 *   /v1/chat/completions with reasoning_effort 'none'. The 5.6 family is now
 *   superseded; every 5.6 price on the page is unchanged and the -sol promo
 *   footnote still reads "at least through November 21, 2026".)
 *   (re-verified 2026-09-30 on the pricing page + the gpt-6.1-sol model page:
 *   ADDED gpt-6.1-sol ($2/$10, cached $0.10 — 5% of input, not 10% — cache
 *   writes $2.50; >272K band $4/$15, cached $0.20, writes $5 not modeled;
 *   1.05M ctx / 128K out; image input; knowledge cutoff Apr 30 2026; effort
 *   low|medium|high|xhigh|max, no none/minimal; tools on /v1/responses only).
 *   It supersedes gpt-6-sol. Every other GPT-6 and 5.6 price on the page is
 *   unchanged and the 5.6-sol promo footnote still reads "at least through
 *   November 21, 2026".)
 *   (verified 2026-10-27 on the gpt-6.1-terra model page, re-hosted at
 *   developers.openai.com/api/docs/models/gpt-6.1-terra: ADDED gpt-6.1-terra
 *   ($1/$5, cached $0.05 — 5% of input — cache writes $1.25; >272K band
 *   $2/$7.50, cached $0.10, writes $2.50 not modeled; 1.05M ctx / 128K out;
 *   image input; knowledge cutoff Jun 1 2026; effort
 *   none|low|medium|high|xhigh|max, default medium; "Tool calling requires
 *   the Responses API" — the same shape as gpt-6.1-sol, served by the bond's
 *   /v1/responses calls. Supersedes gpt-5.6-terra, same tier at $2/$12,
 *   repointed from gpt-6.1-sol.)
 *   (verified 2026-11-18 on the pricing page + the gpt-6.2-astra model page:
 *   ADDED gpt-6.2-astra ($8/$40, cached $0.40 — 5% of input — cache writes
 *   $10; >272K band $16/$60, cached $0.80, writes $20 not modeled; 1.05M ctx /
 *   128K out; image input; knowledge cutoff May 18 2026; effort
 *   low|medium|high|xhigh|max with NO 'none' — live-probed on /v1/responses
 *   with tools at every level 2026-11-18, and the 'none' rejection's error
 *   names exactly those five; temperature → 400; forced tool_choice → 200).
 *   It supersedes gpt-6-astra (the same flagship tier at $10/$50). The 5.6-sol
 *   promo footnote now reads "available until November 30, 2026" — the
 *   KNOWN_DIVERGENCES expiry in check-model-freshness.mjs was extended to
 *   match. Web search stays $10/1k calls on reasoning models.)
 *   (verified 2026-11-18 on the pricing page + the gpt-6.2-sol model page:
 *   ADDED gpt-6.2-sol ($2/$10, cached $0.10 — 5% of input — cache writes
 *   $2.50; >272K band $4/$15, cached $0.20, writes $5 not modeled; 1.05M ctx /
 *   128K out; image input; knowledge cutoff Jun 1 2026; effort
 *   low|medium|high|xhigh|max with NO 'none' — the model page states the API
 *   rejects 'none', and all five levels were probed live with tools on
 *   /v1/responses 2026-11-18; temperature → 400; forced tool_choice → 200).
 *   It supersedes gpt-6.1-sol (same $2/$10 tier, newer generation); gpt-6-sol
 *   / 5.6-sol / 5.5 / 5.4 repointed one hop to it. No GPT-6.2 terra or luna id
 *   exists on either page. The 5.6-sol promo footnote ("until November 30,
 *   2026") and web-search price are unchanged.)
 *   (re-read 2026-12-01 04:42Z on the pricing page and its .md twin,
 *   developers.openai.com/api/docs/pricing.md: the Standard table still
 *   prints gpt-5.6-sol on the PROMO card ($4/$20, cached $0.40, 30m write
 *   $5) and the footnote still reads "GPT-5.6 Sol's promotional pricing is
 *   available until November 30, 2026". 04:42Z is 2026-11-30 20:42 Pacific —
 *   November 30 had not ended in the provider's own timezone — so no
 *   post-promo rate is published yet. The catalog keeps LIST $5/$30, the
 *   never-under-charge value for when the promo lapses, and the entry's
 *   KNOWN_DIVERGENCES row in check-model-freshness.mjs stays LAPSED on
 *   purpose: its drift against models.dev's promo card keeps firing until
 *   the page names what follows the promo. Re-read it after 2026-12-01
 *   08:00Z. Every other cataloged OpenAI entry on the page is unchanged
 *   (gpt-6.2-astra, gpt-6.2-sol, gpt-6.1-sol, gpt-6-astra, gpt-6.1-terra,
 *   gpt-6-luna, gpt-6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5.5, gpt-5.4,
 *   gpt-5.4-mini), as is web search at $10/1k.)
 *   (re-read 2026-12-01 08:45Z — 2026-12-01 00:45 Pacific, so November 30 HAD
 *   ended in the provider's own timezone: the pricing page (.md twin, and the
 *   HTML, whose Last-Modified is 06:58Z = 2026-11-30 22:58 Pacific) is
 *   identical to the 04:42Z read — Standard table still on the promo card,
 *   footnote still "…available until November 30, 2026". The model page
 *   developers.openai.com/api/docs/models/gpt-5.6-sol prints the same card and
 *   calls it "a 20% reduction in input pricing and a 33% reduction in output
 *   pricing", i.e. off $5/$30 — the list the catalog carries — and the
 *   changelog's newest entry is Nov 24. So the page printed a rate its own
 *   footnote dated as expired and named no successor: nothing to fold.
 *   The four gpt-5.6-sol rows stayed open and check-model-freshness.mjs
 *   KNOWN_DIVERGENCES stayed LAPSED at that read, so the drift against
 *   models.dev's promo card kept firing. $4/$20 would have become the catalog
 *   rate only once the page stopped calling it promotional (footnote removed;
 *   an end date that moved is an extension and re-dates the divergence entry
 *   instead) — a stale table under the unchanged end-dated footnote is not a
 *   permanent card. OpenAI's /v1/organization/usage answers 404 to the
 *   workspace's only OpenAI key (checked the same day), so the billed rate
 *   cannot be read any other way; the page is the whole evidence.
 *   First-party facts this read DID settle: the three GPT-5.6 model pages
 *   (gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna) each publish "Feb 16, 2026
 *   knowledge cutoff" — the catalog's three "not published — best-effort
 *   estimate" 2026-03-01 values are corrected to it. Every other cataloged
 *   OpenAI price on the page is unchanged (gpt-6.2-astra, gpt-6.2-sol,
 *   gpt-6.1-sol, gpt-6-astra, gpt-6.1-terra, gpt-6-luna, gpt-6-sol,
 *   gpt-5.6-terra, gpt-5.6-luna, gpt-5.5, gpt-5.4, gpt-5.4-mini), as is web
 *   search at $10/1k.)
 *   (re-read 2026-12-01 12:37Z — the page was rebuilt at 10:25Z and now
 *   publishes the post-promo card: the Standard table prints gpt-5.6-sol at
 *   LIST again ($5.00 / $30.00, cached input $0.50, 30m write $6.25), the
 *   footnote no longer names GPT-5.6 Sol (it covers the Law, Rosalind and
 *   Healthcare configurations through December 31, 2026), and the model page
 *   prints the same card ($5 / $0.5 / $6.25 / $30). That is exactly what the
 *   catalog carries, so no rate changes: the promo lapsed back to list, and
 *   models.dev is the stale side — it still carries $4/$20, which fires as
 *   drift. check-model-freshness.mjs carries that as a dated
 *   KNOWN_DIVERGENCES entry (through 2026-12-14), not as catalog error. Every
 *   other cataloged OpenAI entry on the page is unchanged (gpt-6.2-astra,
 *   gpt-6.2-sol, gpt-6.1-sol, gpt-6-astra, gpt-6.1-terra, gpt-6-luna,
 *   gpt-6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5.5, gpt-5.4, gpt-5.4-mini),
 *   as is web search at $10/1k.)
 *   (verified 2026-12-12 on developers.openai.com/api/docs/pricing.md,
 *   /api/docs/models/gpt-6.3-astra.md, and /api/docs/guides/reasoning.md:
 *   ADDED gpt-6.3-astra ($8/$40, cached $0.40 — 5% of input — 30m cache writes
 *   $10; >272K band $16/$60, cached $0.80, 30m writes $20 not modeled; 1.05M
 *   ctx / 922K max input / 128K out; text/image/audio input; knowledge cutoff
 *   May 18 2026; effort low|medium|high|xhigh|max with NO 'none' — live-probed
 *   on /v1/responses with function tool + web_search at every level 2026-12-12,
 *   and the 'none' rejection's error names exactly those five; temperature →
 *   400; forced tool_choice → 200). Supersedes gpt-6.2-astra (same $8/$40
 *   flagship tier, newer generation); gpt-6-astra repointed one hop to it. No
 *   GPT-6.3 sol, terra or luna id exists on the pricing page. Every other
 *   cataloged OpenAI entry and web search ($10/1k) are unchanged.)
 *   (verified 2026-12-12 on developers.openai.com/api/docs/pricing.md
 *   (#healthcare-model-configurations and Tools), /api/docs/changelog.md (Dec
 *   11 entry), help.openai.com/en/articles/20001656-healthcare-model-configurations-in-the-openai-api,
 *   and base /api/docs/models/gpt-6.3-astra.md: ADDED gpt-6.3-astra-healthcare
 *   ($8/$40, cached $0.40 — 5% of input — 30m cache writes $10; promotional
 *   pricing available at least through December 31, 2026 per pricing footnote,
 *   no separate post-promo card published — re-verify after 2026-12-31; >272K
 *   band $16/$60, cached $0.80, 30m writes $20 not modeled; inherits base
 *   gpt-6.3-astra 1.05M ctx / 922K max input / 128K out, vision, and May 18
 *   2026 knowledge cutoff; no standalone model page exists, 404). Live-probed
 *   2026-12-12 on /v1/responses: effort low|medium|high|xhigh|max default
 *   medium with NO 'none' (error names exactly those five) and 'minimal'
 *   rejected with web_search; temperature → 400; forced tool_choice → 200;
 *   vision image → 200; code_interpreter → 200; streaming web_search beside a
 *   function tool ran a real web_search_call ($10/1k). Domain-specialized
 *   healthcare configuration — does not supersede gpt-6.3-astra.)
 * - Google: https://ai.google.dev/gemini-api/docs/pricing (gemini-3.6-flash GA
 *   2026-07-21 $1.50/$7.50 supersedes 3.5-flash as the agentic flagship;
 *   gemini-3.1-pro-preview still the pro tier — "3.5 Pro" has NOT shipped as
 *   of 2026-07-28 despite the coming-soon badge; do not add until it has an id)
 *   (re-verified 2026-08-13: gemini-3.7-flash "New Stable" — supersedes
 *   3.6-flash as the flash flagship at the SAME list price ($1.50/$7.50, cache
 *   read $0.15), with a launch promo ($0.75/$3.75, cache read $0.075) through
 *   2026-12-31 billed here at list; specs from /docs/models/gemini-3.7-flash:
 *   1M ctx / 65,536 out, thinking low|medium|high (no minimal), vision, tools,
 *   caching, search grounding, code execution, url context)
 *   (re-verified 2026-08-21: the pricing page shows that SAME launch promo on
 *   gemini-3.6-flash too, verbatim "$0.75 through December 31, 2026. $1.50
 *   starting January 1, 2027." for input, "$3.75 … $7.50" for output and
 *   "$0.075 … $0.15" for caching read — i.e. the promo is flash-tier-wide, not
 *   3.7-only as the 2026-08-13 note assumed. Both flash entries therefore stay
 *   at the post-promo list rate ($1.50/$7.50, cache read $0.15) under the same
 *   never-under-charge policy, each with a KNOWN_DIVERGENCES entry expiring
 *   2026-12-31. gemini-3.5-flash carries no promo: still $1.50/$9.00, $0.15)
 *   (re-verified 2026-09-02: gemini-3.8-flash "New Stable" — supersedes
 *   3.7-flash, which the models page now calls "previous-generation". THIRD id
 *   on the same flash-tier promo row, verbatim "$0.75 through December 31,
 *   2026. $1.50 starting January 1, 2027." / "$3.75 … $7.50" / "$0.075 …
 *   $0.15", so it too is cataloged at list with a KNOWN_DIVERGENCES entry.
 *   Specs from /docs/models/gemini-3.8-flash: 1M ctx / 65,536 out, thinking
 *   low|medium|high, vision, tools, caching, search grounding, code execution,
 *   url context — identical surface to 3.7-flash. Knowledge cutoff is published
 *   by neither Google nor models.dev for this id)
 *   (re-verified 2026-10-14: gemini-4-argon "New Stable" — ADDED, the first
 *   Gemini 4 id and the flagship-reasoning tier. List $4/$20, implicit cache
 *   read $0.20 (explicit caching unsupported, no write premium/storage fee),
 *   launch promo $2/$10 + $0.10 through 2026-11-30 → KNOWN_DIVERGENCES.
 *   Specs from /docs/models/gemini-4-argon: 1M unified ctx / 65,536 out
 *   (up to 1M via long decode, not requested), thinking low|medium|high
 *   default "On (medium)", text+image+video+audio+PDF input, function calling
 *   + search grounding + code execution + URL context; knowledge cutoff
 *   unpublished by Google — models.dev lead 2026-03. Does NOT supersede
 *   3.8-flash: different tier — flash is the $1.50/$7.50 fast/agentic line
 *   Google still recommends, and no Gemini 4 flash id exists yet.)
 *   (verified 2026-11-12: gemini-4-hydrogen "Stable" — ADDED, the flash-tier
 *   successor (the what's-new page: "Recommended upgrade from Gemini 3.8
 *   Flash and earlier Gemini 3 and 2.5 models"), so gemini-3.8-flash is now
 *   superseded and 3.7/3.6/3.5 repointed one hop. Verified on the provider's
 *   own pages: /docs/pricing §Gemini 4 Hydrogen Standard $1.50/$7.50,
 *   implicit cache read $0.075 (0.05× input, the Gemini 4 ratio; explicit
 *   caching unsupported, no write premium), search grounding $14/1k after the
 *   shared 5,000/month free allowance, NO launch-promo row (unlike the 3.x
 *   flash launches — flat list rates, no KNOWN_DIVERGENCES needed);
 *   /docs/models/gemini-4-hydrogen: 1M unified ctx / 65,536 synchronous out,
 *   text+image+video+audio+PDF input, function calling + search grounding +
 *   code execution + URL context, Stable id; /docs/thinking: thinking_level
 *   low|medium|high|xhigh DEFAULT HIGH — hydrogen introduces xhigh, minimal
 *   unsupported on Gemini 4. Knowledge cutoff unpublished by Google (model
 *   page, what's-new page and model card all silent) — models.dev lead
 *   2026-03, same policy as argon. gemini-4-carbon ($2/$10, 2026-11-10) also
 *   exists but was NOT approved for the catalog.)
 *   (verified 2026-11-23: gemini-4-neon "Stable" — ADDED (owner ✅), a NEW
 *   mid tier the what's-new page places "between Gemini 4 Hydrogen and
 *   Gemini 4 Carbon", NOT a successor of any carried tier (the flash tier
 *   still supersedes to hydrogen; pro stays per the same-tier rule, with a
 *   matching INTENTIONAL_FAMILY_OVERLAPS entry). Verified on the provider's
 *   own pages: /docs/models/gemini-4-neon pricing table Standard $3.00/$15.00
 *   flat (no launch-promo row, no KNOWN_DIVERGENCES), implicit cache read
 *   $0.15 (explicit caching unsupported, no write premium/storage fee), search
 *   grounding $14/1k after the shared 5,000/month free allowance; same page
 *   specs: 1M unified ctx / 65,536 synchronous out (1M via long decode, not
 *   requested), text+image+video+audio+PDF input, function calling + search
 *   grounding + code execution + URL context, Stable id, paid tier only;
 *   /docs/whats-new-gemini-4-neon: thinking_level low|medium|high|xhigh
 *   DEFAULT HIGH, "rejects minimal with an error"; in-range temperature /
 *   top_p / top_k are silently IGNORED (out-of-range 400s), so no
 *   rejectsTemperature flag. Knowledge cutoff published by neither Google
 *   nor models.dev for this id — carried from the argon/hydrogen 2026-03
 *   lead.)
 *   (re-verified 2026-12-01 on https://ai.google.dev/gemini-api/docs/pricing
 *   — it now redirects to https://aistudio.google.com/docs/pricing — and on
 *   /docs/deprecations: the Gemini 4 launch promo ENDED 2026-11-30. The page
 *   still prints both sentences — "$2.00 through November 30, 2026. $4.00
 *   starting December 1, 2026." for argon input, "$10.00 … $20.00" for
 *   output, "$0.10 … $0.20" for implicit caching — so the list rates the
 *   catalog carries are the ones in effect from 2026-12-01. models.dev still
 *   has the promo, which is why argon keeps a (now dated) KNOWN_DIVERGENCES
 *   row. Every other cataloged Google rate is unchanged: neon $3/$15,
 *   implicit cache read $0.15; hydrogen $1.50/$7.50, $0.075; 3.8-flash and
 *   3.6-flash "$0.75 through December 31, 2026. $1.50 starting January 1,
 *   2027." with their $0.075 → $0.15 cache reads; 3.1-pro-preview $2/$12,
 *   $0.20 up to 200K prompts, "No shutdown date announced"; search grounding
 *   $14/1k after the shared 5,000/month. 3.7-flash and 3.5-flash have NO
 *   price section any more: /docs/deprecations lists each with shutdown
 *   "N/A" because the "endpoint is not shutting down and automatically
 *   routes API requests to" 3.8-flash / 3.6-flash. Synthase never sends to
 *   either id — like 3.8- and 3.6-flash they are superseded and resolve to
 *   gemini-4-hydrogen — so their entries keep their last published rates
 *   for historical usage. Argon: released October 13, 2026, "No shutdown
 *   date announced".)
 *   (verified 2026-12-04 on the provider's own /docs/deprecations,
 *   /docs/changelog and /docs/pricing (aistudio.google.com): gemini-4-argon
 *   is DEPRECATED. The changelog entry "Gemini 4 Argon deprecation" is dated
 *   December 1, 2026, and all three pages say the same thing — "Effective
 *   December 15, 2026, it will no longer be available to select in Google AI
 *   Studio. API requests to `gemini-4-argon` will automatically route to
 *   `gemini-4-carbon` at Gemini 4 Carbon rates"; the deprecations table gives
 *   shutdown December 15, 2026, recommended replacement `gemini-4-carbon`.
 *   So argon now carries `deprecatedAt` and KEEPS its rates and request
 *   shape: carbon's card is identical ($4.00 / $20.00, implicit cache read
 *   $0.20), the changelog adds that "Standard, Batch, Flex, and Priority
 *   rates also match" and "Both models share the same API schema and rate
 *   limits", and its migration guide says "Upgrading requires no request
 *   schema changes" (thinking levels low|medium|high, default medium — same
 *   as argon). Carbon only "can spend more thinking tokens on complex tasks",
 *   which bills at the same output rate. NOT `supersededBy`: the catalog does
 *   not carry gemini-4-carbon, which still awaits its own owner ✅. The
 *   2026-12-01 read above predates the announcement — it ran at ~04:40Z,
 *   more than three hours before December 1 began in Pacific. Every other
 *   cataloged Google rate re-read unchanged that day: neon $3/$15, $0.15;
 *   hydrogen $1.50/$7.50, $0.075; 3.8-flash and 3.6-flash "$0.75 through
 *   December 31, 2026. $1.50 starting January 1, 2027." with $0.075 → $0.15
 *   cache reads; 3.1-pro-preview $2/$12, $0.20 up to 200K prompts; search
 *   grounding $14/1k after the shared 5,000/month.)
 *   (verified 2026-12-16 on https://aistudio.google.com/docs/models/gemini-4-carbon,
 *   /docs/pricing and /docs/deprecations: ADDED gemini-4-carbon ("Stable",
 *   released 2026-11-10) and marked gemini-4-argon supersededBy
 *   gemini-4-carbon (argon shut down 2026-12-15 and routes to carbon). Pricing
 *   table Standard $4.00/$20.00, implicit cache read $0.20 (explicit caching
 *   unsupported, no write premium), search grounding $14/1k after the shared
 *   5,000/month free allowance. Specs: 1,048,576 unified ctx / 65,536 default
 *   synchronous out (1M via long decode, not requested), text+image+video+audio
 *   +PDF/document input, function calling + Google Search + code execution +
 *   URL context, thinking low|medium|high default medium. Knowledge cutoff
 *   unpublished on Google's page — carried from models.dev 2026-03 lead, same
 *   policy as argon/neon/hydrogen. Re-checked /docs/deprecations:
 *   gemini-3.1-pro-preview still reads "No shutdown date announced".)
 *   (verified 2026-12-18 on https://aistudio.google.com/docs/models/gemini-helium,
 *   /docs/pricing, /docs/thinking, /docs/whats-new-gemini-helium,
 *   /docs/changelog, /docs/deprecations and the DeepMind model card: ADDED
 *   gemini-helium ("Stable", GA 2026-12-18) and marked gemini-4-hydrogen
 *   supersededBy it, with 3.5-3.8 Flash repointed one hop — the changelog and
 *   the what's-new page both say Helium succeeds gemini-4-hydrogen. It is
 *   served on generateContent as well as the Interactions API, so the bond's
 *   endpoint reaches it. Pricing table Standard $1.50/$7.50, implicit cache
 *   read $0.075 (explicit caching unsupported, no write premium), no
 *   launch-promo row; search grounding $14/1k after the shared 5,000/month.
 *   Specs: 1,048,576 unified ctx / 65,536 default output, text+image+video
 *   +audio+document input, function calling + Google Search + code execution
 *   + URL context, thinking minimal|low|medium|high|xhigh default high.
 *   Knowledge cutoff March 2026, on the model card. Live through the bond the
 *   same day: all five levels served beside a function tool and google_search
 *   and a sixth value was refused; a forced tool call and temperature 0
 *   served; a real search ran beside a function tool. Every other cataloged
 *   Google rate re-read unchanged: carbon $4/$20, $0.20; neon $3/$15, $0.15;
 *   hydrogen $1.50/$7.50, $0.075; 3.8-flash and 3.6-flash "$0.75 through
 *   December 31, 2026. $1.50 starting January 1, 2027."; 3.1-pro-preview
 *   $2/$12, $0.20 up to 200K prompts. /docs/deprecations lists "No shutdown
 *   date announced" for every cataloged Google id, hydrogen included.
 *   ANNOUNCED, not yet in effect: /docs/caching and /docs/pricing say
 *   "Starting January 12, 2027, cache writes on all Gemini 4 models cost
 *   1.25x your service tier's base input rate". The page does not say whether
 *   that covers gemini-helium, and the Google bond reports no cache-write
 *   tokens, so no entry here meters it — re-verify when it takes effect.)
 *   (verified 2026-12-22 on https://aistudio.google.com/docs/pricing,
 *   /docs/models/gemini-3.5-flash, /docs/models/gemini-3.6-flash,
 *   /docs/deprecations, /docs/changelog and /docs/whats-new-gemini-3.6, and
 *   live on generateContent: gemini-3.5-flash's output rate corrected from
 *   $9.00 to $7.50. models.dev moved that id to $1.50/$7.50 and the gate
 *   filed the output as drift. Google no longer publishes ANY rate for
 *   gemini-3.5-flash — /docs/pricing has no section for it and its model page
 *   has no pricing table. That page opens "Deprecated: Gemini 3.5 Flash
 *   (`gemini-3.5-flash`) is deprecated and has been replaced by Gemini 3.6
 *   Flash (`gemini-3.6-flash`). It is no longer available to select in Google
 *   AI Studio, and API requests to `gemini-3.5-flash` are automatically
 *   routed to `gemini-3.6-flash`."; the 2026-10-08 changelog entry and
 *   /docs/deprecations (shutdown "N/A" — "the endpoint is not shutting down
 *   and automatically routes API requests to `gemini-3.6-flash`") say the
 *   same; /docs/whats-new-gemini-3.6 lists "Gemini 3.5 Flash" beside
 *   `gemini-3.6-flash` in its migration table and says of 3.6 Flash
 *   "Reduced pricing: Lower output token costs than 3.5 Flash". Live, a
 *   generateContent request sent to `gemini-3.5-flash` answered 200 with
 *   `modelVersion: gemini-3.6-flash`, the same as the identical request sent
 *   to `gemini-3.6-flash`. So a request to this id bills on the 3.6-flash
 *   card — list $1.50/$7.50, cache read $0.15 — and the entry now carries
 *   it, in place of the $9.00 output rate 3.5 Flash had as its own model
 *   (the 2026-12-01 read kept that as the last published rate). The
 *   3.6-flash promo ("$0.75 through December 31, 2026. $1.50 starting
 *   January 1, 2027." / "$3.75 … $7.50" / "$0.075 … $0.15") is billed at
 *   list here, as on 3.6- and 3.8-flash. Every other cataloged Google rate
 *   re-read unchanged: carbon $4/$20, $0.20; neon $3/$15, $0.15; hydrogen
 *   and helium $1.50/$7.50, $0.075; 3.1-pro-preview $2/$12, $0.20 up to 200K
 *   prompts; search grounding $14/1k after the shared 5,000/month.)
 * - xAI: https://docs.x.ai/developers/models + /developers/grok-4-7 +
 *   /developers/model-capabilities/text/reasoning (re-read 2026-09-30:
 *   grok-4.7 flagship: $2/$6, cached $0.50, 500K ctx, ≥200K prompts bill 2× —
 *   not modeled; reasoning_effort low|medium|high|xhigh default high, image
 *   input, knowledge cutoff May 2026, "No text output limit"; live-probed on
 *   /v1/chat/completions with tools, forced + required tool_choice,
 *   temperature 0, xhigh and an image — all 200, effort 'none' 400s.
 *   grok-4.6 (re-read 2026-09-30 from the models page's model list — its own
 *   page now redirects to grok-4-7; specs from that page as archived
 *   2026-09-10): $2/$6, cached $0.50, 500K ctx, image input, reasoning_effort
 *   low|medium|high|xhigh default high, knowledge cutoff February 1, 2026 —
 *   cataloged superseded by grok-4.7.
 *   grok-4.5 still served at $2/$6, cached $0.30; grok-4.3 still served at
 *   $1.25/$2.50 with the bigger 1M window; grok-code-fast-1 no longer listed)
 *   (re-verified 2026-11-23 via the LIVE /v1/models list, queried with the
 *   production key: grok-4.7 / 4.6 / 4.5 / 4.3 and the 4.20 variants all
 *   still served, but grok-build-0.1 is GONE — not in the list, dispatch
 *   404s "does not exist or your team does not have access", and the docs
 *   sitemap keeps a model page only for grok-4-7. Catalog entry disabled.)
 * - Chinese public holidays (DeepSeek's peak excludes them): the State
 *   Council's notices — 2026 at
 *   https://www.12371.gov.cn/web/article/web/content_1451614684968525824.html,
 *   2027 (published 2026-11-05, read 2026-11-17) at
 *   https://paper.people.com.cn/rmrb/pc/content/202611/06/content_30189674.html
 *   (see CHINA_PUBLIC_HOLIDAYS)
 * - DeepSeek: https://api-docs.deepseek.com/quick_start/pricing +
 *   /updates/ (re-verified 2026-12-24 on the US host's own cards,
 *   api.deepinfra.com/models/deepseek-ai/DeepSeek-V4.1-Flash-1214 and
 *   deepseek-ai/DeepSeek-V4-Flash-Vision-Exp: DeepInfra CUT both to 49% of
 *   the cards read on 2026-12-15 and 2026-11-23. Flash-1214 went from
 *   cents_per_input_token 0.00002 / output 0.00006 to 0.0000098 / 0.0000294
 *   ($0.098/$0.294/MTok, cache read 0.03× = $0.00294); Vision-Exp from
 *   0.000044 / 0.000132 to 0.00002156 / 0.00006468 ($0.2156/$0.6468/MTok,
 *   cache read 0.03181818× = $0.00686). Both now read `discount: null` (on
 *   2026-12-17 Flash-1214 still listed the higher card beside
 *   `discount: 0.51`), with no cache-write premium and neither deprecated
 *   nor replaced, so both `regionPricing.us` rows moved to the new cards.
 *   The native CN cards were not re-read today and are unchanged.
 *   Earlier, 2026-12-15: `deepseek-flash`'s US re-host moved to the
 *   `DeepSeek-V4.1-Flash-1214` snapshot — owner ✅ — no price moved. Verified
 *   that day on the providers' own surfaces. DeepSeek's pricing card (still an
 *   SPA; read in the route's JS chunk): MODEL VERSION is now
 *   `DeepSeek-V4.1-Flash-1214` for `deepseek-flash` (`DeepSeek-V4-Pro-0813`
 *   for `deepseek-v4-pro`), and footnote (1) says the retired names'
 *   requests "are served by the DeepSeek-V4.1-Flash-1214 model and billed at
 *   the Flash price" — so -1017 is no longer the weights native serves. Every
 *   price is unchanged and was re-read cell by cell: cache hit 0.003 / 0.022,
 *   input 0.15 / 0.66, output 0.6 / 1.98 off-peak, ×2 at peak, the peak-hours
 *   sentence verbatim as below; 1M ctx, max out 384K. DeepInfra's live cards
 *   for `deepseek-ai/DeepSeek-V4.1-Flash-1214` and `-1017`, read the same
 *   day: identical — cents_per_input_token 0.00002 ($0.20/MTok),
 *   cents_per_output_token 0.00006 ($0.60/MTok),
 *   rate_per_input_token_cached 0.03 (= $0.006/MTok), no cache-write premium;
 *   ctx 1,048,576 / max out 393,216; -1214 is public, not deprecated, no
 *   `replaced_by`, imported 2026-12-14, "an upgraded DeepSeek-V4.1-Flash
 *   release that uses parallel tool calling" — so `regionPricing.us` is
 *   unchanged and the bump is a weights decision, as the -1017 one was.
 *   Earlier, 2026-11-23: ADDED deepseek-v4-flash-vision-exp — owner ✅ —
 *   as a US-only DeepInfra re-host entry. Verified on the providers' own
 *   surfaces today: DeepSeek's pricing page footnote (1) — the retired name
 *   "is still accepted, but the corresponding models have been retired,
 *   their requests are served by the DeepSeek-V4.1-Flash-1017 model and
 *   billed at the Flash price", so the vision weights are served by no
 *   native endpoint and the entry pins `regions: ['us']` with the Flash card
 *   as the (unreachable) native reference; and DeepInfra's live model card
 *   api.deepinfra.com/models/deepseek-ai/DeepSeek-V4-Flash-Vision-Exp —
 *   cents_per_input_token 0.000044 ($0.44/MTok),
 *   cents_per_output_token 0.000132 ($1.32/MTok),
 *   rate_per_input_token_cached 0.03181818 (= $0.014/MTok), no cache-write
 *   premium; ctx 1,048,576 / max out 262,144; "supports image input with
 *   visual grounding"; tools + structured output; "configurable reasoning
 *   effort (low/high/max, or disabled)". Every other card price unchanged
 *   from the 2026-10-20 read. Earlier, 2026-11-17: the 2027 State Council
 *   holiday notice landed above —
 *   no DeepSeek card change; this morning's freshness-gate chunk read found the
 *   peak-rule sentence and every price unchanged, so the 2026-10-20
 *   verification stands. Earlier, verified 2026-10-20 — the whole rate card RE-READ, unchanged:
 *   pro 0.66/1.98/0.022 off-peak ×2 peak, flash 0.15/0.6/0.003, peak windows
 *   and the Chinese-public-holidays exclusion verbatim as before. The page is
 *   now a client-rendered SPA — its HTML is an app shell and the card text
 *   lives in the route's JS chunk, which is where this read came from; the
 *   freshness gate reads it there too. New on the card: footnote (1) now says
 *   the retired flash ids' requests "are served by the DeepSeek-V4.1-Flash-1017
 *   model and billed at the Flash price" — so -1017 is also the weights under
 *   the native evergreen `deepseek-flash` id (a weights fact, not a pricing
 *   one; the flash card itself did not move). The page also lists standalone
 *   Search & Fetch APIs at $0.75 per 1k requests (harness tool-call billing
 *   starts 2026-11-01 Beijing) — not a surface this catalog prices.
 *   Earlier, verified 2026-09-23: the announced 2026-09-14 routing of
 *   `deepseek-v4-pro` to V4.1 Flash was WITHDRAWN: V4 Pro keeps its card
 *   0.66/1.98/0.022 off-peak, so its staged `scheduledPricing` was deleted.
 *   The card now also says peak hours exclude Chinese public holidays, which
 *   `peakPricing` cannot express — peak is billed on those weekdays too.
 *   Earlier, 2026-09-10: legacy deepseek-chat/-reasoner ids fully
 *   retired 2026-07-24 — never in this catalog. The 2026-09-10 re-read caught
 *   the V4.1-Flash release DAY-OF: new evergreen id `deepseek-flash` at
 *   off-peak miss $0.15 / hit $0.003 / out $0.6 (peak ×2, same Mon-Fri UTC
 *   windows, 1M ctx / 384K out), the V4 flash + vision-exp ids RETIRED with
 *   their names "temporarily routed" to V4.1 Flash at Flash prices (the
 *   `deepseek-v4-flash` entry is repriced to that card), and `deepseek-v4-pro`
 *   announced to route to V4.1 Flash at Flash prices from 2026-09-14 12:00
 *   Beijing (staged as `scheduledPricing` there); the pro card itself is
 *   unchanged (V4-Pro-0813, 0.66/1.98/0.022 off-peak). The card qualifies the
 *   peak windows BY DAY — "01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through
 *   Friday (all other hours are off-peak)" — so the windows are
 *   `daysOfWeekUtc`-restricted rather than daily. `deepseek-v4-flash-vision-exp`
 *   is retired with the rest of V4 flash; it stayed uncatalogued until the
 *   2026-11-23 owner ✅ added its DeepInfra US re-host (see the newest note).
 *   The US re-host rates (DeepInfra) are unchanged from the 2026-09-06 read —
 *   `DeepSeek-V4-Flash-0731` at $0.06/$0.18, cache read $0.015; DeepInfra also
 *   listed `deepseek-ai/DeepSeek-V4.1-Flash` on 2026-09-10 at $0.30/$1.20
 *   (cache read 0.02× input) — 2× native, not wired. See each entry's
 *   `regionPricing`.)
 * - Moonshot: https://platform.kimi.ai/docs/models + DeepInfra's model API for
 *   the US re-host (kimi-k3 flagship 2026-07-16
 *   — 2.8T MoE, 1M ctx, $3/$15 — NOT added: thinking is forced-on with
 *   reasoning_content that must be replayed through tool loops, the same
 *   constraint that kept kimi-k2.7-code out. BOTH are now in the catalog: the
 *   moonshot bond gained preserved thinking (reasoning replayed through tool
 *   loops), so kimi-k3 is the Moonshot pick.)
 *   (re-verified 2026-09-10 on platform.kimi.ai/docs/models: kimi-k2.5 was
 *   officially discontinued 2026-08-31 — calls 404 — so its entry is now
 *   `disabled: true`. kimi-k3 / kimi-k2.6 / kimi-k2.7-code all still Active.)
 *   (re-verified 2026-10-11 on api.deepinfra.com/models/: the US re-host
 *   DEPRECATED moonshotai/Kimi-K2.7-Code on 2026-09-29 with replaced_by
 *   Kimi-K3 — a live probe sat 221 s with no content, then streamed chunks
 *   labeled Kimi-K3 — so kimi-k2.7-code is native-only (regions ['cn']) and
 *   its US modelMap entry is gone. kimi-k3's US re-host is healthy, rates
 *   unchanged.)
 *   (re-verified 2026-10-23 across platform.kimi.ai — docs/models,
 *   docs/pricing/chat (server-rendered table), docs/api/models-overview and
 *   docs/guide/kimi-k3-1-pro-quickstart: K3.1 series released —
 *   kimi-k3.1-pro-highspeed added ($4/$20, cached input $0.20, 5m cache
 *   writes $4 / 1h $8; reasoning_effort low|high|max; max_completion_tokens
 *   default 131072 / max 1048576 — also re-read for kimi-k3, whose 65K
 *   "conservative" cap was stale and is now the documented 131072). kimi-k3
 *   superseded by kimi-k3.1-pro-highspeed. DeepInfra lists NO K3.1 re-host
 *   (only Kimi-K3 / Kimi-K2.6), so the new model is native-only. Banner:
 *   K2-series stops for new signups 2026-10-31, full retirement planned end
 *   of December 2026 — kimi-k2.6/k2.7-code/k2.5 need a retirement pass then.)
 *   (re-verified 2026-12-28 on platform.kimi.ai: docs/models,
 *   docs/pricing/chat, docs/guide/kimi-k3-2-flash-quickstart,
 *   docs/api/models-overview, docs/guide/use-reasoning-effort,
 *   docs/api/responses and docs/pricing/websearch. kimi-k3.2-flash added:
 *   Kimi's first Flash tier at $0.30/$1.20, cached input $0.006, cache writes
 *   $0.30 (5m) / $0.60 (1h); 1M ctx; image + video input; reasoning_effort
 *   low|medium|high|xhigh|max. Every level and a forced tool call served live
 *   on api.moonshot.ai the same day. It complements K3.1 Pro (the flagship
 *   tier stays selectable), so nothing is superseded by it. K3.1 rates
 *   unchanged. No Kimi entry carries `webSearchToolType` since that day:
 *   through the bond no search ran any more, and with the request shape that
 *   makes it run, 6 of 18 (K3.2 Flash) and 10 of 18 (K3.1 Pro) search turns at
 *   effort high ended with no answer (measured on the kimi-k3.1-pro entry).
 *   DeepInfra now lists a Kimi-K3.1-Pro deployment and still no K3.2 Flash
 *   re-host.)
 *   (re-verified 2027-01-01 via live GET https://api.moonshot.ai/v1/models
 *   and live dispatch probes: Moonshot retired the K2 series at end of
 *   December 2026 as announced. `/v1/models` now lists only `kimi-k3`,
 *   `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed` and `kimi-k3.2-flash`; native
 *   dispatch to `kimi-k2.7-code` and `kimi-k2.6` returns HTTP 404 ("Not
 *   found the model ... or Permission denied"). `kimi-k2.7-code` is now
 *   `disabled: true` and `supersededBy: 'kimi-k3.2-flash'` (DeepInfra
 *   already dropped it on 2026-09-29, so no host serves it). `kimi-k2.6`
 *   dropped its native `cn` region (`regions: ['us']` only; DeepInfra's
 *   `moonshotai/Kimi-K2.6` still serves all three Synthase shapes live).)
 * - MiniMax: https://platform.minimax.io/docs/guides/pricing-paygo
 *   (unchanged; minimax-m3 $0.30/$1.20 is a "permanent 50% off" list rate)
 *   (re-verified 2026-10-19 across platform.minimax.io — pricing-paygo,
 *   models-intro, the text-generation guide, the text-chat-openai reference,
 *   faq/models, the model release notes and the prompt-caching page: M3 rates
 *   unchanged at $0.30/$1.20/cache-read $0.06; MiniMax-M3.1-Flash (released
 *   2026-10-19) added at $0.15/$0.60/cache-read $0.015, 1M ctx, multimodal,
 *   ALWAYS thinks (thinking.type "disabled" → 400) with depth via
 *   reasoning_effort low|medium|high|xhigh|max (API default max); no
 *   cache-write line item exists for ANY MiniMax model (billing components
 *   are new input + cache hit + output only). M2.5/M2.7 closed to new users
 *   2026-10-19 and retire 2026-11-18, with M2.x plan traffic auto-routed to
 *   M3.1-Flash.)
 *   (re-verified 2026-12-04 across platform.minimax.io — pricing-paygo,
 *   models-intro, the text-generation guide, the text-chat-openai and
 *   text-anthropic-api references, the prompt-caching page, faq/models and
 *   the model release notes — plus minimax.io/blog/m4: MiniMax-M4 (released
 *   2026-12-03) ADDED at $0.80/$3.10/cache-read $0.05, 1M ctx, multimodal
 *   (text+image+video in), ALWAYS thinks (`thinking.type: "disabled"` → 400
 *   'model "MiniMax-M4" requires adaptive thinking'; `reasoning_effort`
 *   "none" → 400) with depth via reasoning_effort low|medium|high|xhigh|max
 *   (API default max), max_completion_tokens recommended 131072 / maximum
 *   262144. Billing is still new input + cache hit + output only, so cache
 *   writes bill at the input rate. Live the same day on
 *   api.minimax.io/v1/chat/completions: all five effort levels 200 with
 *   tools, a forced tool_choice enforced (finish_reason "tool_calls"),
 *   temperature 0 and an image part accepted, thinking disabled → 400
 *   "requires adaptive thinking" — so the entry carries no pins. M3.1-Flash
 *   rates unchanged at
 *   $0.15/$0.60/$0.015 and it stays a CURRENT model — the cheap tier. M3
 *   moved to "Legacy Models" the day M4 shipped, so M4 supersedes it (same
 *   flagship tier). MiniMax publishes no knowledge cutoff for M4 and its
 *   weights are not released yet ("we will continue to open-source the model
 *   weights"), so there is no chat template to read one from — the entry
 *   carries the line's last published cutoff (M3.1-Flash's HF chat template:
 *   "Knowledge cutoff: January 2026"). DeepInfra lists no M4 re-host
 *   (api.deepinfra.com/models/list, 2026-12-04), so M4 is native-only.
 *   faq/models now lists M2.7 and M2.5 under "Retired Models".)
 *   (re-verified 2026-12-07 on platform.minimax.io/docs/faq/models and
 *   pricing-paygo, and live on both hosts: M2.5 and M2.7 are GONE, not just
 *   closed. The FAQ's "MiniMax M2.5 and M2.7 Model Retirement Notice" says
 *   "Once retired, API requests to these models will no longer work", and
 *   api.minimax.io/v1/chat/completions answers 404 'The model "MiniMax-M2.5"'
 *   and '"MiniMax-M2.7" is no longer available. (2069)' (MiniMax-M3.1-Flash on
 *   the same key: 200); pricing-paygo lists only M4, M3.1-Flash and M3. The US
 *   re-host of M2.7 is no honest substitute: DeepInfra deprecated
 *   MiniMaxAI/MiniMax-M2.7 (`replaced_by: MiniMaxAI/MiniMax-M3`), and a
 *   one-token call to the old id returned 200 labelled MiniMaxAI/MiniMax-M3 —
 *   the replacement served under the retired id's rate card. Both entries are
 *   now `disabled`, the state each said it was waiting for ("kept priceable
 *   until calls stop answering"); their rates and regions stay so historical
 *   usage prices. M3.1-Flash, the successor both point at, answered 200 live
 *   and is unchanged.)
 *   (re-verified 2026-12-15 across platform.minimax.io — pricing/overview,
 *   models-intro, the text-generation guide, text-models-matrix, the
 *   text-chat-openai / text-chat-anthropic / responses-create references,
 *   text-prompt-caching, rate-limits and faq/models — for the owner's ✅ on
 *   MiniMax-M4-Highspeed. Every documented fact was verified ($1.60/$6.20/
 *   cache-read $0.10; billing is new input + cache hit + output only, so no
 *   cache-write line item; 1M ctx; output default 128K / max 256K; text+image
 *   +video in; ALWAYS thinks, reasoning_effort low|medium|high|xhigh|max, API
 *   default max; no knowledge cutoff published, and M4's weights are still not
 *   on Hugging Face), but the endpoint does not serve the model. On our key,
 *   every spelling tried (`minimax-m4-highspeed`, `MiniMax-M4-Highspeed`,
 *   `MiniMax-M4-highspeed`) → 400 'invalid params, unknown model
 *   "MiniMax-M4-Highspeed" (2013)' on /v1/chat/completions, and the native
 *   spelling → the same 400 on /v1/responses and /anthropic/v1/messages, while
 *   MiniMax-M4 answered 200 beside each call (M3 too on chat/completions; it
 *   is outside the M Plan, which points to our key being a pay-as-you-go one,
 *   so the model's "pay-as-you-go only" is not the blocker) and GET /v1/models
 *   omits it. DECLINED — see the DO NOT ADD block above the MiniMax entries.
 *   M4, M3.1-Flash and M3 are unchanged on the price page (M3 sits under
 *   "Legacy Models" at $0.30/$1.20/$0.06), and web search is still $0.01 /
 *   request. Re-probed MiniMax-M4-Highspeed live 2026-12-16: still 400
 *   "invalid params, unknown model 'MiniMax-M4-Highspeed' (2013)".)
 * - Alibaba: https://www.alibabacloud.com/help/en/model-studio/deep-thinking
 *   (qwen3.8-max GA'd 2026-08-03 on the pay-as-you-go international API and is
 *   IN the catalog — verified 2026-08-04: flat $2/$6 per MTok on
 *   help.aliyun.com/en/model-studio/model-pricing (Singapore International
 *   CNY 14.988/44.965 at the same fixed conversion that maps qwen3.7-max's
 *   CNY 18.736/56.207 to its $2.50/$7.50 list), 1M ctx, hybrid thinking,
 *   tools. Cache rates come from the ZH context-cache doc
 *   (help.aliyun.com/zh/model-studio/context-cache), which lists qwen3.8-max
 *   as supported in every region under the unconditional standard table
 *   (implicit: hit 20% of input, creation 100%; explicit: hit 10%, creation
 *   125%) — the EN edition of that doc simply lags (zero qwen3.8 mentions),
 *   which an earlier pass misread as "excepted/console-only". qwen3.7-max
 *   still runs its 50%-off promo — billed here at list, $2.50/$7.50)
 *   (re-verified 2026-08-15 against api.deepinfra.com/models/: qwen3.8-max's US
 *   re-host rates are unchanged — $1.65/$4.951, cache read 0.1248× input =
 *   $0.206. DeepInfra also began serving `Qwen/Qwen3.8-2.4T-A95B` on
 *   2026-08-12; by DeepInfra's own description it is the OPEN-WEIGHT variant of
 *   Qwen3.8 Max (2.4T MoE, 95B active), 262,144 ctx / 131,072 out, $2/$6 with
 *   cache read 0.1× input. NOT added: it is the same tier as qwen3.8-max, which
 *   the catalog already offers, and it costs MORE on that very host ($2/$6 vs
 *   $1.65/$4.951), so nothing would ever select it — and carrying both would
 *   put two selectable Alibaba flagships in one family. Revisit only if Alibaba
 *   publishes it as a distinct first-party DashScope model id.)
 *   (re-verified 2026-08-28 on the per-model pages, which publish USD rates per
 *   region directly — a better source than the CNY pricing table: qwen3.8-max's
 *   Singapore implicit-cache rate is $0.25, NOT the 20%/$0.40 the ZH cache doc's
 *   standard table implies. That doc names qwen3.8-max, qwen3.8-flash and
 *   qwen3.8-2.4t-a95b as exceptions and defers to the console; the model pages
 *   are the console's figures. qwen3.7-max's $0.50 (20%) is confirmed unchanged.
 *   qwen3.8-flash (2026-08-26) ADDED: $0.15/$0.47, implicit cache $0.016, 1M ctx
 *   / 131,072 out, Image+Text+Video input, tools, hybrid thinking ON by default
 *   with thinking_budget. It is cn-region-only — api.deepinfra.com has no
 *   Qwen/Qwen3.8-Flash — so ALIBABA_US_MODEL_MAP needs no entry.)
 *   (re-verified 2026-10-10: DashScope RETIRED qwen3-coder-plus — the native
 *   compatible-mode endpoint 404s "Model not exist." on every request shape
 *   and the id is gone from its own /v1/models list, while the help-center
 *   model page still describes it (docs lag the endpoint). The catalog entry
 *   dropped its cn region and is now US/DeepInfra-only, whose rates re-verified
 *   unchanged the same day: $0.30/$1, cache read 0.3333× input.)
 *   (re-verified 2026-11-17 across the provider's own pages: qwen4-max
 *   (released 2026-11-16) ADDED. alibabacloud.com/help/en/model-studio/
 *   qwen4-max + the EN model-pricing page: Singapore intl $1.5/$4.5 with
 *   explicit/implicit cache read $0.075 (5% of input) and every Global region
 *   at $1.413/$4.24 with cache read $0.071 — the ZH context-cache doc lists
 *   qwen4-max OUTSIDE its standard 20% cache-read table and defers to the
 *   console, whose per-region figures the pricing page publishes (explicit
 *   5m creation 125%, 1h 200%; implicit creation 1× input). 1M ctx / 131,072
 *   out (262,144 thinking), Text+Image+Video input in every region, hybrid
 *   thinking ON by default (thinking_budget, native reasoning_effort
 *   low|high|xhigh exists but the bond sends the budget form), parallel tool
 *   calling. US = DeepInfra (Qwen/Qwen4-Max), read live the same day off
 *   api.deepinfra.com/models/Qwen/Qwen4-Max: $1.413/$4.24, cache read
 *   0.0502477× input = $0.071, no write premium, multimodal + input-video
 *   tags, and the host's live list carries exactly one qwen4 id (no dated
 *   snapshot sibling). Knowledge cutoff: not published by either host —
 *   best-effort estimate. qwen4-max supersedes qwen3.8-max: same
 *   agentic-flagship tier, cheaper at list on both hosts.)
 *   (re-verified 2026-11-24: models.dev indexed qwen4-max that day carrying
 *   the EXPLICIT 5m cache-creation rate ($1.875 = 125% of input) as its
 *   cache_write. The split was re-checked the same day on the provider's own
 *   pages — context-cache (EN: "No additional fees are charged for enabling
 *   the implicit cache mode", non-hit input billed as standard input_token),
 *   explicit-cache-qwen4 (5m creation ~125%, 1h ~200%), and the
 *   model-pricing page's cache note — and a live probe showed the bond's
 *   system-block cache_control marker leaves a Chat Completions request in
 *   IMPLICIT mode (usage: no cache_creation fields; the explicit
 *   prompt_cache_breakpoint form reports them), so the catalog keeps
 *   cache write at 1× input and the divergence is recorded in
 *   check-model-freshness.mjs's KNOWN_DIVERGENCES like the qwen3.x
 *   siblings. DeepInfra's Qwen/Qwen4-Max card re-read live: unchanged.
 *   qwen3-coder-plus's US/DeepInfra card also re-verified unchanged
 *   ($0.30/$1, cache read 0.3333× input = $0.10, not deprecated) — its
 *   natively-retired id will never appear under models.dev's alibaba
 *   provider, so the freshness check now suppresses that model's
 *   "not found" warning as re-host-only.)
 *   (re-verified 2026-12-07 on the model-pricing page, the qwen4-max model
 *   page, context-cache, regions and explicit-cache-qwen4 — EN and ZH; all
 *   last-updated that day but explicit-cache-qwen4, 2026-12-03: the NATIVE
 *   Alibaba cards above were the wrong scope's. Alibaba prices each model
 *   twice, once per service deployment scope, and a workspace's scope — not
 *   the endpoint — picks the row (regions: the Virginia region "use[s]
 *   Workspaces to distinguish service deployment scopes", Global and United
 *   States). The alibaba bond's default host has been
 *   dashscope-us.aliyuncs.com (US Virginia) since 2026-04-09 and production
 *   sets no DASHSCOPE_BASE_URL, so `cn` never reached the Singapore
 *   international endpoint these notes assumed; and production's workspace is
 *   in the Global scope — read live from inside the production API process:
 *   its key is served the ids the pricing page offers in Virginia only under
 *   Global (qwen3.8-max-0902, qwen3.7-max-2026-05-20, qwen3.7-max-2026-06-08,
 *   qwen-plus, kimi-k3.1-pro, glm-5.1, …) and a one-token call to
 *   qwen3.8-max-0902 completed. The Global rows are now the native cards of
 *   qwen4-max ($1.413/$4.24), qwen3.8-max ($1.650/$4.951) and qwen3.8-flash
 *   ($0.113/$0.382); the region-pinned rows stay $1.5/$4.5, $2/$6 and
 *   $0.15/$0.47. qwen3.7-max's Global row ($1.65/$4.951) was verified the
 *   same way but is NOT carried: it beats both this card and the US re-host
 *   on every axis, so the catalog's cheapest-region-leads rule would move
 *   `cn` to the default — a default-region change, which is an owner
 *   decision. models.dev moved qwen4-max to the Global card between
 *   2026-12-04 and 2026-12-07 — Alibaba did not reprice (the 2026-11-27
 *   archived pricing page shows both rows) — which is the drift the gate
 *   flagged; it still mirrors the region-pinned card for the other three, so
 *   those disagreements are recorded in check-model-freshness.mjs's
 *   KNOWN_DIVERGENCES.
 *   CACHE, the same day: a request carrying the alibaba bond's system-block
 *   cache_control marker is billed on Alibaba's EXPLICIT cache — live on
 *   dashscope-us for qwen4-max, qwen3.8-max, qwen3.8-flash and qwen3.7-max
 *   (first request: usage.prompt_tokens_details = { cached_tokens: 0,
 *   cache_type: "ephemeral", cache_creation_input_tokens: 6025,
 *   cache_write_tokens: 6025, cache_creation: { ephemeral_5m_input_tokens:
 *   6025 } }; repeat: cached_tokens 6025), as explicit-cache-qwen4 says it
 *   will ("The existing cache_control content block marker remains compatible
 *   and works the same way as prompt_cache_breakpoint"). The 2026-11-24 probe
 *   above no longer holds, so the four cache_write rows in KNOWN_DIVERGENCES
 *   that rested on it were hiding real drift: writes are NOT free. The bond
 *   now reports the written tokens (cacheCreationInputTokens, both transports)
 *   and the corrected native cards carry the published explicit write price —
 *   125% of input for qwen3.8-max (context-cache), "approximately 125%" for
 *   the Qwen4 series (explicit-cache-qwen4; $1.767, see the entry).
 *   NOT published, so left as they were and still open in the gate: Alibaba
 *   prints no dollar cache price for qwen4-max, qwen3.8-max or qwen3.8-flash
 *   (context-cache: "for the specific prices, see the Bailian console"; the
 *   price tables exclude cache prices — checked EN, ZH, a browser render and
 *   the 2026-11-27 archived copy). qwen4-max's read stays $0.075 against
 *   models.dev's $0.071, and qwen3.8-flash's write stays 1× input against
 *   models.dev's $0.20, until those Virginia/Global figures are read off the
 *   console. qwen3.7-max's cache_write row went with the other three — its
 *   premise was just as false — so that model's drift (a card held at the
 *   region-pinned rates against models.dev's explicit 1.25×) is left visible
 *   rather than suppressed. All three were found the same evening — the next
 *   note says where, and they are carried.)
 *   (re-verified 2026-12-07, late: those cache prices ARE published, on the
 *   PER-MODEL pages, whose slugs use dashes — alibabacloud.com/help/en/
 *   model-studio/qwen3-8-flash, qwen3-8-max, qwen3-7-max and qwen4-max (the
 *   dotted spellings 404, which is why the afternoon pass read "console
 *   only": the model-pricing page prints no cache prices, and the
 *   context-cache and explicit-cache-qwen4 docs defer to the console). Each
 *   page prints, per region and per service deployment scope, Input, Output,
 *   Input(Implicit Cache) — the cache-hit input price —, Explicit Cache
 *   Creation and Explicit Cache Read. The US (Virginia) rows, in the order
 *   input / output / cache hit / explicit creation / explicit read:
 *     Global scope (what a native turn bills under):
 *       qwen3.8-max    $1.65 / $4.951 / $0.206 / $2.063 / $0.137
 *       qwen3.8-flash  $0.113 / $0.382 / $0.014 / $0.177 / $0.014
 *       qwen3.7-max    $1.65 / $4.951 / $0.33 / $2.063 / $0.165
 *     US scope (the region-pinned card qwen3.7-max's entry still holds):
 *       qwen3.7-max    $2.5 / $7.5 / $0.50 / $3.125 / $0.25
 *   and Singapore International prints that same qwen3.7-max card. So carried:
 *   - WRITE = Explicit Cache Creation of the card's scope. The bond's marker
 *     bills a Synthase turn on the explicit cache (live again 2026-12-07 on
 *     all four models: a 4.9K-token write on the first request, a read on
 *     the repeat).
 *     qwen3.8-flash $0.113 → $0.177, which had been 1× input for want of a
 *     figure. qwen3.7-max $2.5 → $3.125, the creation price of the card it
 *     holds — models.dev's figure, so that drift closes on the provider's
 *     page, not on a default-region decision (still the owner's: the Global
 *     card is cheaper than this one and than the US re-host on every line).
 *   - READ = Input (Implicit Cache), the cache-hit input price, which is the
 *     HIGHER of the page's two hit prices wherever they differ. A request
 *     sent without the marker (a caller that passes no cacheControl) is
 *     billed that price, a marker request the lower Explicit Cache Read, so
 *     neither cache mode is ever under-metered. qwen3.8-max $0.25 → $0.206
 *     and qwen3.8-flash $0.016 → $0.014; the old figures were the Singapore
 *     International readings of 2026-08-28. models.dev still carries those,
 *     so both are recorded divergences in check-model-freshness.mjs.
 *   qwen4-max's page prints no cache figures (its "Cache unit price" label
 *   links to explicit-cache-qwen4#billing, whose read row says "See Model
 *   pricing"). Its Virginia figures are on the provider's own model-pricing
 *   page as it stood on 2026-11-20 (web.archive.org/web/20261120221612/
 *   https://www.alibabacloud.com/help/en/model-studio/model-pricing, "Last
 *   Updated: Nov 20, 2026"), at the foot of the "United States (Virginia)"
 *   table: "qwen4-max — Cache unit prices (per million tokens) | Cache
 *   creation (5m) | Cache creation (1h) | Explicit/implicit cache hit |
 *   $1.767 | $2.827 | $0.071". Every Global-scope region printed that card
 *   and the 2026-11-17 note above read it live; the page dropped those tables
 *   by 2026-11-27 and nothing since contradicts them. Its read is now $0.071
 *   (was $0.075, the Singapore International hit) and its write $1.767 is the
 *   printed figure, not only 125% of input. models.dev agrees on both.)
 *   (verified 2026-12-16 on https://www.alibabacloud.com/help/en/model-studio/
 *   qwen4-35b-a3b, /model-pricing and api.deepinfra.com/models/Qwen/Qwen4-35B-A3B:
 *   ADDED qwen4-35b-a3b (released 2026-12-04, 35B/3B sparse MoE, 1M ctx, 128K
 *   non-thinking / 256K thinking out, text+image+video in, hybrid thinking).
 *   Native card = US (Virginia) Global scope ($0.057/$0.339, cache read $0.003,
 *   explicit 5m cache write $0.071; models.dev mirrors Singapore International
 *   $0.06/$0.36/$0.003/$0.075 — recorded as a verified pair in
 *   KNOWN_DIVERGENCES). US re-host = DeepInfra Qwen/Qwen4-35B-A3B ($0.06/$0.36,
 *   cache read 5% = $0.003, not deprecated), mapped in ALIBABA_US_MODEL_MAP.
 *   Also probed third-party Alibaba candidates live on dashscope-us.aliyuncs.com
 *   (our Global-scope endpoint): kimi-k3.1-pro-prime,
 *   mindlab/macaron-v1.1-coding-venti, mindlab/macaron-v1.1-venti and
 *   mindlab/macaron-v1.1-venti-pro all return 404 "Model not exist."
 *   (model_not_found; MindLab models are Singapore International-only on
 *   model-pricing and kimi-k3.1-pro-prime is absent). DECLINED — see DO NOT ADD
 *   note above the Alibaba entries.)
 *   (verified 2026-12-25 on https://www.alibabacloud.com/help/en/model-studio/
 *   macaron-v1-1-venti-ultra-by-mindlab and /model-pricing, both "Last Updated:
 *   Dec 25, 2026": DECLINED mindlab/macaron-v1.1-venti-ultra, see the note
 *   above the Alibaba entries. Its model page and the pricing page's MindLab
 *   table print ONE card, Singapore / International scope: $4/$20, cache hit
 *   $0.20, explicit cache creation $0.20, explicit cache hit $0.20. Context
 *   1,048,576; max output 131,072, the same in thinking mode; text, image and
 *   video in; function calling supported; web search not supported. Alibaba
 *   publishes no knowledge cutoff and no thinking or reasoning-effort
 *   parameter for it (the effort list on models.dev is that registry's own
 *   claim), and it has no US (Virginia) or Global-scope row. Sent through this
 *   bond to dashscope-us.aliyuncs.com with the platform's key: a tool-less
 *   temperature-0 call, a chat turn with one function tool and a forced tool
 *   call each answer HTTP 404 "Model not exist." (model_not_found), while
 *   qwen4-35b-a3b is served on all three from the same key and host. The same
 *   key answers 401 invalid_api_key on dashscope-intl (Singapore), for this
 *   id and for qwen3.8-flash alike. api.deepinfra.com/models/list carries no
 *   Macaron or MindLab model, so there is no US re-host.)
 *   (verified 2026-12-25 on https://www.alibabacloud.com/help/en/model-studio/
 *   macaron-v1-1-venti-max-by-mindlab and /model-pricing, both "Last Updated:
 *   Dec 25, 2026": DECLINED mindlab/macaron-v1.1-venti-max on the same
 *   evidence as venti-ultra. Its model page and the pricing page's MindLab
 *   table print ONE card, Singapore / International scope: $4/$20, cache hit
 *   $0.20, explicit cache creation $0.20, explicit cache hit $0.20. Context
 *   1,048,576; max output 131,072, the same in thinking mode; text, image and
 *   video in; function calling supported; web search not supported. Alibaba
 *   publishes no knowledge cutoff and no thinking or reasoning-effort
 *   parameter for it, and it has no US (Virginia) or Global-scope row. Sent
 *   through this bond to dashscope-us.aliyuncs.com with the platform's key: a
 *   tool-less temperature-0 call, a chat turn with one function tool and a
 *   forced tool call each answer HTTP 404 "Model not exist."
 *   (model_not_found), while qwen4-35b-a3b answers 200 on all three from the
 *   same key and host. The same key answers 401 invalid_api_key on
 *   dashscope-intl for this id and for the control alike.
 *   api.deepinfra.com/models/list (426 models) carries no Macaron or MindLab
 *   model, so there is no US re-host.)
 * - Zhipu: https://docs.z.ai/guides/overview/pricing + docs.z.ai/guides/llm/
 *   glm-5.3 (verified 2026-08-26: glm-5.3 shipped 2026-08-14 and IS in the
 *   catalog — $1.40/$4.40, cached $0.26, i.e. glm-5.2's card unchanged, 1M ctx,
 *   128K out, text-only, reasoning_effort low|high|max with reasoning no longer
 *   disableable. It supersedes glm-5.2: same tier, same base weights, gains are
 *   post-training only. NOT on DeepInfra — api.deepinfra.com/models/zai-org/
 *   GLM-5.3 returns "model not found", so it is cn-region-only for now and the
 *   ZHIPU_US_MODEL_MAP needs no entry.
 *   glm-5.3-flash (2026-08-26, natively multimodal, 1M ctx, 128K out) added
 *   2026-08-27 at the LIST card ($0.15/$0.50, cached $0.03 — verified on the
 *   Z.ai pricing page) so metering never under-charges during the 50%-off
 *   launch promo ($0.075/$0.25) that runs to 2026-09-09 24:00 UTC+8; the promo
 *   is a KNOWN_DIVERGENCES entry in check-model-freshness. US path is the
 *   DeepInfra re-host zai-org/GLM-5.3-Flash, which bills exactly the list card
 *   ($0.15/$0.50, cache read 0.2x = $0.03 — verified live 2026-08-27), mapped
 *   in molecule-dev's ZHIPU_US_MODEL_MAP.)
 *   (re-verified 2026-09-10 on https://docs.z.ai/guides/overview/pricing: the
 *   promo ended on schedule 2026-09-09 24:00 UTC+8 and the page prints the list
 *   card again — $0.15/$0.50, cached input $0.03, no promo footnote. models.dev
 *   still carries the expired promo rate, so the KNOWN_DIVERGENCES entry now
 *   runs to a fixed 2026-12-09 re-verify date.)
 *   (verified 2026-09-23: glm-5.3-flashx ADDED — the ~200 tokens/s tier of the
 *   GLM-5.3-Flash series. Pricing page: $0.37/$1.25, cached input $0.075,
 *   cache storage free. Chat-completion reference: id `glm-5.3-flashx` in the
 *   vision request enum, 128K max output, reasoning_effort low|high|max
 *   (default max), function tools supported. GLM-5.3-Flash guide: 1M ctx,
 *   video/image/text/file input. No published knowledge cutoff. Not on
 *   DeepInfra (zai-org/GLM-5.3-FlashX 404s), so cn-region-only. glm-5.3 and
 *   glm-5.3-flash rates unchanged on the same page.)
 *   (re-verified 2026-10-13: glm-5.3-flash flipped to cn-default — DeepInfra's
 *   zai-org/GLM-5.3-Flash deployment is intermittently overloaded (429
 *   engine_overloaded "Model busy, retry later" across the 2026-10-10 →
 *   2026-10-13 cron sweeps, while two other DeepInfra models 200 on the same
 *   key at the same moment). Z.ai pricing page unchanged: $0.15/$0.50, cached
 *   $0.03. DeepInfra's card re-verified live and identical (input $0.15,
 *   output $0.50, cache read 0.2× input); deployment not deprecated.
 *   'us' stays selectable at that same card, like deepseek-flash's cn-first
 *   default. glm-5.3 / glm-5.3-flashx unchanged, cn-only.)
 *   (re-verified 2026-10-20: every GLM rate on the pricing page is UNCHANGED —
 *   glm-5.3 / glm-5.2 $1.40/$4.40 (cached $0.26), glm-5.3-flashx $0.37/$1.25
 *   (cached $0.075), glm-5.3-flash $0.15/$0.50 (cached $0.03), glm-5 $1/$3.20
 *   (cached $0.20); the page states "All prices are in USD", cached-input
 *   storage "Limited-time Free", no other promo footnote. The 2026-10-20 06:35
 *   alert's 15 "price drifts" were FALSE: models.dev added/changed its
 *   `zhipuai` entry — open.bigmodel.cn's CNY card converted to USD (glm-5.3
 *   $1.19516/$4.18306 = ¥8/¥28 input/output, ¥2 cached, converted at ≈6.694;
 *   same relation holds for every other GLM entry) — and check-model-freshness
 *   compared this card against it. The zhipu bond bills z.ai
 *   (https://api.z.ai/api/paas), whose models.dev mirror is `zai` and carries
 *   the same card exactly; PROVIDER_MAP in check-model-freshness.mjs now points
 *   there. No catalog price changed.)
 *   (verified 2026-12-02: glm-5.4 ADDED — verified on
 *   https://docs.z.ai/guides/overview/pricing,
 *   https://docs.z.ai/guides/llm/glm-5.4, and
 *   https://docs.z.ai/api-reference/llm/chat-completion: $1.40/$4.40, cached
 *   input $0.26, cache storage "Limited-time Free" (same rate card as glm-5.3;
 *   glm-5.3, glm-5.3-flash, and glm-5.3-flashx rates unchanged). 1M ctx, 128K
 *   max output, natively multimodal input (video/image/text/file —
 *   supportsVision: true), function tools, reasoning_effort low|high|max
 *   (default max; we default to high, matching glm-5.3) with thinking always
 *   enabled (`thinking.type` only supports `enabled`). Supersedes glm-5.3
 *   (same flagship tier and rate card); glm-5.2 and glm-5 repoint one hop to
 *   glm-5.4; glm-5.3-flash and glm-5.3-flashx remain selectable as Zhipu's
 *   cheaper tiers. Not on DeepInfra (checked api.deepinfra.com/models/list
 *   2026-12-02); EU region added 2026-12-18 via Mistral EU (`api.eu.mistral.ai`
 *   `zai-glm-5-4` for `glm-5.4` as default `['eu', 'cn']`, and `zai-glm-5-3-flash`
 *   for `glm-5.3-flash` as `['us', 'eu', 'cn']`, billed at 1.1× Mistral list
 *   rates verified on docs.mistral.ai/models/zai-glm-5-4 and zai-glm-5-3-flash).)
 *   (re-verified 2026-12-24 on the US host's own card,
 *   api.deepinfra.com/models/zai-org/GLM-5.2: DeepInfra CUT it 25%, from
 *   $0.75/$2.40 to cents_per_input_token 0.00005625 ($0.5625/MTok) and
 *   cents_per_output_token 0.00018 ($1.80/MTok), cache read
 *   0.18666667 × input = $0.105/MTok (was $0.14); `discount: null`, not
 *   deprecated, no `replaced_by`. The card also lists explicit cache-write
 *   multipliers (1.25× for 5m, 2× for 1h), which the bond never requests. So
 *   glm-5.2's `regionPricing.us` moved. Z.ai's own pricing page was not
 *   re-read today.)
 * - Mistral: https://docs.mistral.ai/inference/pricing/ +
 *   /models/mistral-large-4-0 + /models/mistral-5-flash + /models/mistral-5-nano +
 *   /inference/regional-inference + /inference/conversations/reasoning
 *   (verified 2026-12-17: ADDED mistral-large-4 (GA, Oct 2026), mistral-5-flash
 *   (Public Preview, 2026-12-17), and mistral-5-nano (Public Preview, 2026-12-17).
 *   Standard global list rates on docs.mistral.ai/inference/pricing/:
 *   mistral-large-4 $0.70/$2.10 (cached $0.07), mistral-5-flash $0.21/$0.60
 *   (cached $0.025), mistral-5-nano $0.105/$0.30 (cached $0.0125); no cache-write
 *   premium. Regional inference (api.eu.mistral.ai / api.us.mistral.ai) bills
 *   1.1× standard pricing (+10% on input, output, cached reads, and cache writes).
 *   Live-probed 2026-12-17 across api.mistral.ai, api.eu.mistral.ai, and
 *   api.us.mistral.ai: all three models are served on Global and EU (1,048,576
 *   ctx, 262,144 max out, vision + native PDF document_url, function calling +
 *   forced tool_choice 'any'/named, multi-turn thinking replay, prompt_cache_key
 *   hits verified) and return 400 invalid_model on US (only mistral-small-2603
 *   is on US), so all three are pinned to `regions: ['eu']` via api.eu.mistral.ai
 *   at the 1.1× regional card. Reasoning effort (live-verified): mistral-large-4
 *   accepts low|medium|high (default high) and accepts temperature 0; mistral-5-flash
 *   and mistral-5-nano accept low|high|max (default high) and return 400 on
 *   temperature=0 ("temperature is controlled by reasoning_effort for this model;
 *   omit it or use 1.0") → rejectsTemperature: true. No webSearchToolType
 *   (Mistral regional endpoints support function calling only).
 *   DO NOT ADD zai-glm-5-4, zai-glm-5-3-flash, zai-glm-5-3, deepseek-v4-1-flash-1017
 *   under provider mistral — those are partner re-hosts; zai-glm-5-4 and
 *   zai-glm-5-3-flash serve the 'eu' region of glm-5.4 and glm-5.3-flash via
 *   the zhipu-eu bond (deepseek-v4-1-flash-1017 is older -1017 weights vs -1214).)
 *
 * Knowledge-cutoff dates on non-Anthropic entries are best-effort estimates
 * where the provider doesn't publish one; the provider sources above verify
 * id / pricing / context window.
 */
export const MODELS: readonly ModelDefinition[] = [
  // ---------------------------------------------------------------------------
  // Anthropic
  // Verified: https://platform.claude.com/docs/en/about-claude/models/overview
  //           https://platform.claude.com/docs/en/build-with-claude/effort
  // Effort is output_config.effort with adaptive thinking on 4.6+ models —
  // budget_tokens is REJECTED (400) on fable-5 / opus-4-8 / sonnet-5 and
  // deprecated on the 4.6 family. Only Haiku 4.5 still uses budget_tokens.
  // ---------------------------------------------------------------------------
  {
    id: 'claude-fable-5-2',
    provider: 'anthropic',
    // temperature / top_p / top_k → 400 (model overview "Good to know",
    // verified 2026-12-16); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Fable 5.2',
    description: 'Most capable Anthropic — frontier reasoning & long-horizon agents',
    // Fast mode (Claude API): $16/$80 per MTok (2× standard; pricing page
    // fast-mode table, verified 2026-12-16). Cache multipliers stack on the
    // fast input rate: read 0.025× ($0.40), 5m write 1.25× ($20).
    fastPricing: {
      inputPricePerMTok: 16,
      outputPricePerMTok: 80,
      cacheReadPricePerMTok: 0.4,
      cacheWritePricePerMTok: 20,
    },
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Adaptive thinking is ALWAYS ON; effort controls depth (low through max,
    // default high). Forced tool_choice (any/tool) returns 400 per overview
    // "Good to know" (verified 2026-12-16).
    rejectsForcedToolChoice: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 8,
    outputPricePerMTok: 40,
    // 5m cache write is 1.25× input ($10); cache hits are 0.025× input ($0.20,
    // verified on pricing + fable-5-2 overview 2026-12-16).
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 10,
    // Reliable knowledge cutoff Jun 2026 (model page "Specifications").
    knowledgeCutoff: '2026-06-01',
  },
  {
    id: 'claude-fable-5-1',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Fable 5.1',
    description: 'Most capable Anthropic — frontier reasoning & long-horizon agents',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Thinking is ALWAYS ON (adaptive); effort is the only depth control, and
    // all five levels are supported (effort docs, verified 2026-09-01).
    // Default/recommended is high; xhigh/max for the most capability-sensitive
    // agentic work, medium/low for routine work.
    // tool_choice any/tool → 400 "tool_choice: type "tool" and "any" are not
    // supported for this model" (probed live 2026-09-23). Discovery and
    // starting-point selection send `auto` for it instead (request-shape.ts).
    rejectsForcedToolChoice: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Dynamic-filtering server tools, same as the rest of the 4.6+ Anthropic
    // fleet. Not currently sent by Synthase beyond webSearchToolType
    // (request-shape.ts forwards only that one).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 10,
    outputPricePerMTok: 50,
    // Cache write is the standard 1.25× input. Cache READ is the documented
    // exception to Anthropic's 0.1× rule: 0.025× input on fable-5-1 /
    // mythos-5-1 only ("$0.25 / MTok", pricing page footnote 1).
    cacheReadPricePerMTok: 0.25,
    cacheWritePricePerMTok: 12.5,
    // Reliable knowledge cutoff Jun 2026 (model page "Specifications").
    knowledgeCutoff: '2026-06-01',
    // Superseded by claude-fable-5-2 (released 2026-11-09, same tier, 20%
    // cheaper at $8/$40 plus fast mode). Still served and priceable.
    deprecatedAt: '2026-11-09',
    supersededBy: 'claude-fable-5-2',
  },
  {
    id: 'claude-fable-5',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Fable 5',
    description: 'Most capable Anthropic — frontier reasoning & long-horizon agents',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Thinking is ALWAYS ON (adaptive); effort is the only depth control.
    // Full five-level ladder (medium was missing here — Fable supports low
    // through max). Default/recommended is high; xhigh for the most
    // capability-sensitive work; low still performs well on routine tasks.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 10,
    outputPricePerMTok: 50,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 1,
    cacheWritePricePerMTok: 12.5,
    knowledgeCutoff: '2026-01-01',
    // Superseded by claude-fable-5-1 (2026-09-01), now pointed one hop forward
    // at claude-fable-5-2 (2026-11-09). Still served and priceable.
    deprecatedAt: '2026-09-01',
    supersededBy: 'claude-fable-5-2',
  },
  {
    id: 'claude-opus-5-6',
    provider: 'anthropic',
    // temperature / top_p / top_k → 400 "`temperature` is deprecated for this
    // model", even at the default value (migration guide "Sampling parameters
    // return an error"; probed live 2026-12-21); callers omit it
    // (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Opus 5.6',
    description: 'Anthropic Opus flagship — long-running agentic coding & knowledge work',
    // Forced tool use (tool_choice any/tool) → 400 `tool_choice: type "tool" and
    // "any" are not supported for this model.` (migration guide, probed live
    // 2026-12-21), as on opus-5-5. Discovery and starting-point selection send
    // `auto` for it instead (request-shape.ts).
    rejectsForcedToolChoice: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // Adaptive thinking is ALWAYS ON: "disabled", "between_tools" and a thinking
    // budget all 400 at every effort level — effort is the only depth control.
    // All five levels; the API default is MEDIUM, as on opus-5-5, though a level
    // is not the same amount of thinking on both (effort page + what's-new
    // page, verified 2026-12-21). NO fast mode on the Claude API: the fast-mode
    // page lists Opus 5.6 on its Google Cloud hosts only, and `speed: "fast"`
    // answers 400 "'claude-opus-5-6' does not support the `speed` parameter"
    // (probed live 2026-12-21) — hence no fastPricing here, unlike opus-5-5.
    // Thinking blocks are bound to their conversation by default here: a replayed
    // block after an edited prefix 400s. That never reaches Synthase — the
    // Anthropic bond replays no thinking blocks — and the tool loop's second
    // request (the assistant's tool_use replayed beside a tool_result) is
    // served (probed live 2026-12-21, same as on opus-5-5).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Same server-tool versions as the rest of the 4.6+ Anthropic fleet. Not
    // currently sent by Synthase beyond webSearchToolType.
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 4,
    outputPricePerMTok: 20,
    // Same prices as opus-5-5: cache hits are 0.05× input = $0.20 (pricing page
    // footnote 2, shared with Opus 5.5 / Sonnet 5.6 / Sonnet 5.5); 5m cache
    // write is the usual 1.25× $5 (1h write $8, not modeled). The full 1M
    // context is billed at standard pricing — no long-context band.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 5,
    // Reliable knowledge cutoff Oct 2026 (model page "Specifications").
    knowledgeCutoff: '2026-10-01',
  },
  {
    id: 'claude-opus-5-5',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Opus 5.5',
    description: 'Anthropic Opus flagship — long-running agentic coding, cheaper than Opus 5',
    // tool_choice any/tool → 400 "tool_choice: type "tool" and "any" are not
    // supported for this model" (probed live 2026-09-23). Discovery and
    // starting-point selection send `auto` for it instead (request-shape.ts).
    rejectsForcedToolChoice: true,
    // Fast mode (research preview, Claude API only): $8/$40 per MTok (pricing
    // page, fast-mode table, verified 2026-09-23). Cache multipliers stack on
    // the fast input rate: read 0.05× (this model's rate), write 1.25×.
    fastPricing: {
      inputPricePerMTok: 8,
      outputPricePerMTok: 40,
      cacheReadPricePerMTok: 0.4,
      cacheWritePricePerMTok: 10,
    },
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // Adaptive thinking is ALWAYS ON: thinking {type:"disabled"} and manual
    // budget_tokens both 400 — effort is the only depth control. All five
    // levels supported; the API default is MEDIUM (not high like opus-5).
    // tool_choice any/tool 400 on this model (auto/none only), as on
    // fable-5-1. 512-token prompt-cache minimum. (Model page + what's-new,
    // verified 2026-09-23.)
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Same server-tool versions as the rest of the 4.6+ Anthropic fleet. Not
    // currently sent by Synthase beyond webSearchToolType.
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 4,
    outputPricePerMTok: 20,
    // Cache READ is a documented exception: 0.05× input ("$0.20 / MTok",
    // pricing page footnote 2). 5-minute cache write is the usual 1.25×.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 5,
    // Reliable knowledge cutoff Jun 2026 (model page "Specifications").
    knowledgeCutoff: '2026-06-01',
    // Superseded by claude-opus-5-6 (released 2026-12-21, same Opus tier, same
    // $4/$20); Anthropic's overview page now lists Opus 5.5 as "Legacy". Still
    // served and priceable, just not OFFERED.
    deprecatedAt: '2026-12-21',
    supersededBy: 'claude-opus-5-6',
  },
  {
    id: 'claude-opus-5',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Opus 5',
    description: 'Anthropic Opus flagship — step-change agentic coding at 4.8 pricing',
    // Fast mode (research preview, Claude API only): same model at up to 2.5×
    // output speed, $10/$50 per MTok (2× standard; platform.claude.com fast-mode
    // docs, verified 2026-07-31). Cache rates follow Anthropic's standard
    // ratios (read 0.1× input, write 1.25× input) applied to the fast input
    // rate. Separate upstream rate limits from standard Opus.
    fastPricing: {
      inputPricePerMTok: 10,
      outputPricePerMTok: 50,
      cacheReadPricePerMTok: 1,
      cacheWritePricePerMTok: 12.5,
    },
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Thinking on by default (adaptive); disabling is only valid at effort
    // high or below (xhigh/max + disabled → 400). Full five-level ladder;
    // Anthropic's rec: xhigh for coding/agentic, but low/medium punch far
    // above their weight on this model. 512-token prompt-cache minimum.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    // Drop-in successor to Opus 4.8 at identical pricing.
    inputPricePerMTok: 5,
    outputPricePerMTok: 25,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 6.25,
    // Not published at verification time — best-effort estimate (≥ Opus 4.8's).
    knowledgeCutoff: '2026-01-01',
    // Superseded by claude-opus-5-5 (released 2026-09-22, same Opus tier,
    // cheaper at $4/$20), now pointed one hop forward at claude-opus-5-6
    // (2026-12-21); Anthropic lists opus-5 below the latest models on its
    // overview page. Still served and priceable, just not OFFERED.
    deprecatedAt: '2026-09-22',
    supersededBy: 'claude-opus-5-6',
  },
  {
    id: 'claude-opus-4-8',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Opus 4.8',
    description: 'Previous Opus — deep reasoning; the opus-5 refusal fallback',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Full five-level ladder (medium was missing here). Anthropic's rec for
    // coding/agentic on Opus 4.8 is xhigh; the API default is high.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 5,
    outputPricePerMTok: 25,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 6.25,
    knowledgeCutoff: '2026-01-01',
    // Superseded by claude-opus-5 (same price, same tier); still served upstream
    // and the recommended refusal-fallback target, so it stays priceable and
    // callable by id — it is just not OFFERED, since opus-5 is a drop-in.
    // `supersededBy` names the CURRENT selectable Opus (opus-5-6, one hop).
    deprecatedAt: '2026-07-28',
    supersededBy: 'claude-opus-5-6',
  },
  {
    id: 'claude-sonnet-5-6',
    provider: 'anthropic',
    // temperature / top_p / top_k → 400, even at their default values
    // (migration guide "Sampling parameters return an error", verified
    // 2026-12-21); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Sonnet 5.6',
    description: 'Fast & capable — the best mix of speed and intelligence at Sonnet cost',
    // Forced tool use (tool_choice any/tool) → 400 `tool_choice: type "tool" and
    // "any" are not supported for this model.` (migration guide, verified
    // 2026-12-21), as on sonnet-5-5. Discovery and starting-point selection
    // send `auto` for it instead (request-shape.ts).
    rejectsForcedToolChoice: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // Adaptive thinking is ALWAYS ON: "disabled" and "between_tools" both 400
    // at every effort level, and so does a thinking budget — effort is the only
    // depth control. All five levels; the API default is MEDIUM, one level
    // below sonnet-5-5's high, and the levels are recalibrated against it
    // (effort page + what's-new page, verified 2026-12-21). A response can
    // open with a thinking block, which the bond streams as `thinking` events.
    // No fast mode on this model (pricing page, fast-mode table). Thinking
    // blocks are bound to their conversation by default here — a replayed
    // block after an edited prefix 400s — which never reaches Synthase: the
    // Anthropic bond replays no thinking blocks.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Same server-tool versions as the rest of the 4.6+ Anthropic fleet. Not
    // currently sent by Synthase beyond webSearchToolType.
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    // Cache hits are 0.05× input = $0.10 (pricing page footnote 2, shared with
    // Opus 5.6 / 5.5 and Sonnet 5.5, verified 2026-12-21); 5m cache write is
    // the usual 1.25× $2.50 (1h write $4, not modeled). The full 1M context is
    // billed at standard pricing — no long-context band.
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 2.5,
    // Reliable knowledge cutoff Oct 2026 (model page "Specifications").
    knowledgeCutoff: '2026-10-01',
  },
  {
    id: 'claude-sonnet-5-5',
    provider: 'anthropic',
    // Setting temperature/top_p/top_k to a non-default value → 400 (model
    // page "Good to know", verified 2026-09-29); callers omit it
    // (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Sonnet 5.5',
    description: 'Fast & capable — the best mix of speed and intelligence at Sonnet cost',
    // Forced tool use (tool_choice any/tool) → 400, a breaking change from
    // sonnet-5 (what's-new page, verified 2026-09-29). Discovery and
    // starting-point selection send `auto` for it instead (request-shape.ts).
    rejectsForcedToolChoice: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Adaptive thinking on by default; all five levels, API default high, and
    // the levels are recalibrated vs sonnet-5 (effort page, verified
    // 2026-09-29). thinking {type:"disabled"} is replaced by "between_tools"
    // — the bond never sends either. Text between tool calls now arrives in
    // thinking blocks, which the bond streams as `thinking` events.
    // 512-token prompt-cache minimum.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Same server-tool versions as the rest of the 4.6+ Anthropic fleet. Not
    // currently sent by Synthase beyond webSearchToolType.
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    // Cache hits are 0.05× input = $0.10 (pricing page footnote 2, shared
    // with Opus 5.5; re-verified 2026-10-08 — the 2026-09-29 add carried the
    // standard 0.1× $0.20); 5m cache write is the usual 1.25× $2.50.
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 2.5,
    // Reliable knowledge cutoff Jun 2026 (model page "Specifications").
    knowledgeCutoff: '2026-06-01',
    // Superseded by claude-sonnet-5-6 (released 2026-12-21, same Sonnet tier,
    // same $2/$10). Still served and priceable, just not OFFERED.
    deprecatedAt: '2026-12-21',
    supersededBy: 'claude-sonnet-5-6',
  },
  {
    id: 'claude-sonnet-5',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Sonnet 5',
    description: 'Fast & capable — near-Opus coding at Sonnet cost',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Adaptive thinking on by default; full five-level ladder (medium was
    // missing here). Default/rec is high, xhigh for the hardest coding/agentic
    // tasks, medium ≈ Sonnet 4.6 at high.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    // The launch "intro" pricing IS the standard price as of 2026-09-01 — the
    // pricing page's own note says the scheduled 2026-09-01 rise to $3/$15
    // will not occur (verified 2026-09-01).
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 2.5,
    knowledgeCutoff: '2026-01-01',
    // Superseded by claude-sonnet-5-5 (released 2026-09-28, same Sonnet tier,
    // same $2/$10), now pointed one hop forward at claude-sonnet-5-6
    // (2026-12-21); Anthropic lists sonnet-5 below the latest models on its
    // overview page. Still served and priceable, just not OFFERED.
    deprecatedAt: '2026-09-28',
    supersededBy: 'claude-sonnet-5-6',
  },
  {
    id: 'claude-opus-4-7',
    provider: 'anthropic',
    // temperature → 400 "`temperature` is deprecated for this model" (probed
    // live 2026-09-23); callers omit it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Opus 4.7',
    description: 'Older Opus — long-horizon agentic work, knowledge work & vision',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Adaptive thinking only — budget_tokens is REJECTED (400); xhigh effort
    // debuted on this model. Unlike opus-5, omitting `thinking` runs WITHOUT
    // thinking — set {type:"adaptive"} explicitly. First model on the new
    // tokenizer (~30% more tokens than 4.6 for the same text).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 5,
    outputPricePerMTok: 25,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 6.25,
    knowledgeCutoff: '2026-01-01',
    // Superseded by claude-opus-4-8 (launched 2026-05-28) at identical pricing;
    // still Active upstream (deprecations page 2026-08-06: retires no sooner
    // than 2027-04-16). NO fast mode — speed:"fast" on 4.7 returns an error
    // (pricing page, fast-mode section). `supersededBy` names the CURRENT
    // selectable Opus (opus-5-6), not the also-superseded 4.8 / 5 / 5.5, so a
    // saved selection resolves forward in one hop.
    deprecatedAt: '2026-05-28',
    supersededBy: 'claude-opus-5-6',
  },
  {
    id: 'claude-opus-4-6',
    provider: 'anthropic',
    label: 'Claude Opus 4.6',
    description: 'Previous-generation Opus — deep reasoning & complex tasks',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
    defaultEffortLevel: 'medium',
    // No xhigh on the 4.6 family; budget_tokens still accepted but deprecated —
    // adaptive + effort is the recommended control.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 5,
    outputPricePerMTok: 25,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 6.25,
    knowledgeCutoff: '2025-05-01',
    // Superseded by the current Opus (opus-5-6, one hop) — kept priceable, not
    // offered.
    deprecatedAt: '2026-06-16',
    supersededBy: 'claude-opus-5-6',
  },
  {
    id: 'claude-sonnet-4-6',
    provider: 'anthropic',
    label: 'Claude Sonnet 4.6',
    description: 'Previous-generation Sonnet — fast & balanced',
    contextWindow: 1_000_000,
    // Was wrongly 64K — Sonnet 4.6 supports 128K output (models overview).
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
    defaultEffortLevel: 'medium',
    // No xhigh on the 4.6 family. Anthropic's recommended default for agentic
    // coding on Sonnet 4.6 is medium (= M); high is its API default (= L).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Current server-tool type per the API reference (verified 2026-08-28);
    // 'code_execution_20250825' was the BETA HEADER date (code-execution-2025-08-25),
    // not a tool type — sending it as one is a 400. Not currently sent by
    // Synthase (request-shape.ts forwards only webSearchToolType).
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 3,
    outputPricePerMTok: 15,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.3,
    cacheWritePricePerMTok: 3.75,
    knowledgeCutoff: '2025-08-01',
    // Superseded by the current Sonnet (sonnet-5-6, one hop) — kept
    // priceable, not offered.
    deprecatedAt: '2026-07-07',
    supersededBy: 'claude-sonnet-5-6',
  },
  {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    // Model page "Good to know": omit temperature/top_p/top_k — a non-default
    // value for ANY of them returns a 400 (verified 2026-10-08); callers omit
    // it (request-shape.ts temperatureParam).
    rejectsTemperature: true,
    label: 'Claude Haiku 5.5',
    description: 'Fastest Anthropic — high-volume classification, extraction & subagents',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // Adaptive thinking only — budget_tokens is the legacy Haiku-4.5 path;
    // effort is the depth control, all five levels with API default MEDIUM
    // (effort page, verified 2026-10-08). Two WAYS this differs from
    // opus-5-5 / sonnet-5-5, both per first-party pages: thinking
    // {type:"disabled"} is ACCEPTED here (at high-or-below effort) — the bond
    // never sends it — and forced tool_choice any/tool still WORKS (the
    // pricing page's tool-token table lists an any/tool count for Haiku 5.5,
    // 406 tokens, where opus-5-5 / sonnet-5-5 have none), so NO
    // rejectsForcedToolChoice pin — discovery/selection force their tool call.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20260209',
    webSearchPricePer1k: 10,
    // Same server-tool versions as the rest of the 4.6+ Anthropic fleet —
    // dynamic-filtering web search is "Claude 4.6 and later models" (web
    // search docs, verified 2026-10-08; Haiku 4.5 predates 4.6, hence its
    // basic variant). Not currently sent by Synthase beyond webSearchToolType.
    codeExecutionToolType: 'code_execution_20260521',
    webFetchToolType: 'web_fetch_20260209',
    inputPricePerMTok: 0.1,
    outputPricePerMTok: 0.5,
    // Standard 0.1× cache read = $0.01; 5m cache write the usual 1.25× =
    // $0.125 (pricing page, verified 2026-10-08). The FIRST Anthropic model
    // priced BY PROMPT LENGTH: prompts over 100K tokens pay 5× ($0.50/$2.50,
    // cache $0.05/$0.625) for the WHOLE request — modeled by longContextPricing,
    // which metering applies from the call's prompt size.
    cacheReadPricePerMTok: 0.01,
    cacheWritePricePerMTok: 0.125,
    longContextPricing: {
      aboveInputTokens: 100_000,
      inputPricePerMTok: 0.5,
      outputPricePerMTok: 2.5,
      cacheReadPricePerMTok: 0.05,
      cacheWritePricePerMTok: 0.625,
    },
    // Reliable + training-data cutoff Jun 2026 (model page "Specifications").
    knowledgeCutoff: '2026-06-01',
  },
  {
    id: 'claude-haiku-4-5-20251001',
    provider: 'anthropic',
    label: 'Claude Haiku 4.5',
    description: 'Fastest Anthropic — quick tasks & iteration',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    // Haiku 4.5 does NOT support output_config.effort (400) or adaptive
    // thinking — it stays on the budget_tokens path, so its levels are
    // budget labels (effortBudgetTokens), not a native effort param.
    supportedEffortLevels: ['4K', '8K', '16K', '32K'],
    defaultEffortLevel: '8K',
    effortBudgetTokens: { '4K': 4000, '8K': 8000, '16K': 16000, '32K': 32000 },
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search_20250305',
    webSearchPricePer1k: 10,
    webFetchToolType: 'web_fetch_20250910',
    inputPricePerMTok: 1,
    outputPricePerMTok: 5,
    // Anthropic 5-minute prompt cache: read 0.1× input, write 1.25× input.
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 1.25,
    knowledgeCutoff: '2025-02-01',
    // Superseded by claude-haiku-5-5 (released 2026-10-07, same Haiku tier at
    // ~1/10 the price with 5× the context); the models overview now lists
    // haiku-4-5 under "Legacy models (still available)". Still served and
    // priceable, just not OFFERED.
    deprecatedAt: '2026-10-07',
    supersededBy: 'claude-haiku-5-5',
  },

  // ---------------------------------------------------------------------------
  // OpenAI
  // Verified: https://developers.openai.com/api/docs/pricing (2026-08-25)
  // GPT-5.6 family GA 2026-07-09: gpt-5.6 is an alias for gpt-5.6-sol; Sol is
  // the frontier tier, Terra the balanced tier, Luna the cheap/fast tier.
  // Cached input is billed at 0.1× input, cache WRITES at 1.25× input — both
  // now published first-party (the page grew explicit "Cached Input"/"Cache
  // Writes" columns; the 1.25× the catalog had been carrying from third-party
  // trackers is confirmed across all three tiers). reasoning_effort values for
  // 5.6 are not yet on the docs page — carried over from gpt-5.5 (low|medium|
  // high|xhigh, default medium); re-verify. Long-context 2× price variants
  // exist upstream — not modeled (same as the Gemini/Grok >200K tiers), and
  // neither are the Batch (0.5×) or Sol "Fast mode" (2×) cards.
  //
  // gpt-6-astra (OpenAI's flagship since 2026-09-04) was withheld until the
  // bond moved to /v1/responses: on /v1/chat/completions it rejects every
  // tool-carrying request (tools + any reasoning_effort → 400, and it has no
  // 'none' effort to fall back on — probed live 2026-09-21). The bond calls
  // /v1/responses on OpenAI's own endpoint since 2026-09-24, where tools +
  // every effort low..max return 200 (probed live 2026-09-24), so astra needs
  // no `toolsRequireReasoningOff` pin. The docs page lists chat/completions
  // tool support too; the live endpoint disagrees — trust the endpoint.
  //
  // gpt-6-sol and gpt-6-luna (released 2026-09-22) are NOT astra's case: both
  // still accept reasoning_effort 'none', and tools + 'none' returns 200 on
  // /v1/chat/completions (probed live 2026-09-23 on our own key), so the same
  // `toolsRequireReasoningOff` pin that serves the 5.6 family serves them. On
  // that endpoint both accept none|low|medium|high|xhigh and reject 'max' —
  // again despite the docs pages listing it. GPT-6 has no Terra tier: sol at
  // $2/$10 is priced at 5.6-terra's tier and undercuts 5.6-sol, so it supersedes
  // both; luna supersedes 5.6-luna at half the price.
  //
  // gpt-6.1-sol (released 2026-09-29) IS astra's case: its model page lists no
  // 'none'/'minimal' effort and says "Use the Responses API for tool calling.
  // Chat Completions is supported without tool calling." The bond calls
  // /v1/responses on OpenAI's own endpoint, so, like astra, it needs no
  // `toolsRequireReasoningOff` pin. Same list price as gpt-6-sol with half the
  // cached-input rate, so it supersedes gpt-6-sol.
  //
  // gpt-6.1-terra (added 2026-10-27) is sol's 6.1 sibling and 5.6-terra's tier:
  // its model page lists a 'none' effort, and "Tool calling requires the
  // Responses API" — the same constraint as sol, served by the bond's
  // /v1/responses calls, so it too needs no `toolsRequireReasoningOff` pin.
  // At $1/$5 it is 5.6-terra's tier at half the price, so 5.6-terra repoints
  // to it.
  //
  // gpt-6.2-astra (released 2026-11-17, added 2026-11-18) is astra's own
  // successor at $8/$40 with cached input at 5% of input (the 6.1-family
  // ratio, not the 10% GPT-6 carried). Like gpt-6-astra it has no 'none'
  // effort — the API rejects it and the error names low|medium|high|xhigh|max,
  // all five verified live with tools on /v1/responses (2026-11-18) —
  // temperature is rejected like the rest of the family, and a forced
  // tool_choice returns 200, so it needs no pins at all.
  //
  // gpt-6.2-sol (released 2026-11-17, added 2026-11-18) is sol's own successor:
  // the same $2/$10 list as gpt-6.1-sol with the same 5% cached-input ratio and
  // $2.50 cache writes, cutoff Jun 1 2026. Identical probe shape to
  // gpt-6.2-astra: no 'none' effort (the rejection's error names exactly
  // low|medium|high|xhigh|max), all five levels verified live with tools on
  // /v1/responses (2026-11-18), temperature → 400, forced tool_choice → 200 —
  // no pins. It supersedes gpt-6.1-sol (same tier, same price, newer
  // generation); no GPT-6.2 terra or luna id exists.
  //
  // gpt-6.3-astra (released 2026-12-11, added 2026-12-12) is astra's next
  // generation at the same $8/$40 list price (cached $0.40, 30m cache writes
  // $10; cutoff May 18 2026; text/image/audio input; Fast mode 2×, no Ultrafast
  // mode). Identical probe shape to gpt-6.2-astra: no 'none' effort (error
  // names low|medium|high|xhigh|max), all five levels verified live with tools
  // + web_search on /v1/responses (2026-12-12), temperature → 400, forced
  // tool_choice → 200. It supersedes gpt-6.2-astra (same flagship tier and
  // price); gpt-6-astra repoints one hop to it. No GPT-6.3 sol, terra or luna
  // id exists.
  //
  // gpt-6.3-astra-healthcare (released 2026-12-11, added 2026-12-12) is
  // OpenAI's healthcare model configuration of gpt-6.3-astra on /v1/responses,
  // pairing clinical instructions with a dedicated medical web-search index at
  // the same $8/$40 card (cached $0.40, 30m writes $10; pricing page footnote:
  // promotional pricing available at least through 2026-12-31, no higher
  // post-promo rate published). Same live probe shape as gpt-6.3-astra: effort
  // low|medium|high|xhigh|max default medium (no 'none'), temperature → 400,
  // forced tool_choice → 200, vision → 200, code_interpreter → 200, streaming
  // web_search beside a function tool emits web_search_call. Coexists with
  // gpt-6.3-astra as a domain-specialized variant rather than superseding it.
  // ---------------------------------------------------------------------------
  {
    id: 'gpt-6.3-astra',
    provider: 'openai',
    label: 'GPT-6.3 Astra',
    description: 'OpenAI flagship — the hardest reasoning & coding work',
    // Documented as 1.05M (922K max input); floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // No 'none' on this model. All five levels verified accepted with tools +
    // web_search on /v1/responses (2026-12-12) — the 'none' rejection's own
    // error message lists exactly these values.
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // temperature → 400 "Unsupported parameter: 'temperature' is not supported
    // with this model." (probed live 2026-12-12).
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    // $10 per 1,000 web_search_call items (pricing page tool table);
    // search-result tokens bill as input.
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier; >272K band ($16/$60, cached $0.80, 30m writes $20) not modeled.
    inputPricePerMTok: 8,
    outputPricePerMTok: 40,
    cacheReadPricePerMTok: 0.4,
    cacheWritePricePerMTok: 10,
    knowledgeCutoff: '2026-05-18',
  },
  {
    id: 'gpt-6.3-astra-healthcare',
    provider: 'openai',
    label: 'GPT-6.3 Astra Healthcare',
    description: 'OpenAI flagship for healthcare — clinical reasoning with medical web search',
    // Inherits base gpt-6.3-astra 1.05M (922K max input); floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // No 'none' on this model. All five levels verified accepted with tools +
    // web_search on /v1/responses (2026-12-12) — the 'none' rejection's own
    // error message lists exactly these values.
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // temperature → 400 "Unsupported parameter: 'temperature' is not supported
    // with this model." (probed live 2026-12-12).
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    // $10 per 1,000 web_search_call items (pricing page tool table);
    // search-result tokens bill as input. Searches OpenAI's medical index.
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier (promotional pricing available at least through 2026-12-31
    // per pricing footnote; no separate post-promo card published); >272K band
    // ($16/$60, cached $0.80, 30m writes $20) not modeled.
    inputPricePerMTok: 8,
    outputPricePerMTok: 40,
    cacheReadPricePerMTok: 0.4,
    cacheWritePricePerMTok: 10,
    knowledgeCutoff: '2026-05-18',
  },
  {
    id: 'gpt-6.2-astra',
    provider: 'openai',
    label: 'GPT-6.2 Astra',
    description: 'OpenAI flagship — the hardest reasoning & coding work',
    // Documented as 1.05M; floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // No 'none' on this model. All five levels verified accepted with tools on
    // /v1/responses (2026-11-18) — the 'none' rejection's own error message
    // lists exactly these values.
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // temperature → 400 "Unsupported parameter: 'temperature' is not supported
    // with this model" (probed live 2026-11-18).
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    // $10 per 1,000 web_search_call items (pricing page tool table, reasoning
    // models); search-result tokens bill as input.
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier; >272K band ($16/$60, cached $0.80, writes $20) not modeled.
    inputPricePerMTok: 8,
    outputPricePerMTok: 40,
    cacheReadPricePerMTok: 0.4,
    cacheWritePricePerMTok: 10,
    knowledgeCutoff: '2026-05-18',
    // Superseded by gpt-6.3-astra (released 2026-12-11, same flagship tier at
    // identical $8/$40 pricing). Still served and priceable — just not offered
    // in the picker.
    deprecatedAt: '2026-12-11',
    supersededBy: 'gpt-6.3-astra',
  },
  {
    id: 'gpt-6-astra',
    provider: 'openai',
    label: 'GPT-6 Astra',
    description: 'OpenAI flagship — the hardest reasoning & coding work',
    // Documented as 1.05M; floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // No 'none' on this model. 'max' verified accepted with tools on
    // /v1/responses (2026-09-24).
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // temperature → 400 "Unsupported parameter: 'temperature' is not supported
    // with this model" (probed live 2026-09-24).
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    // $10 per 1,000 web_search_call items on reasoning models (the bond counts
    // them); search-result tokens bill as input.
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier; >272K band ($20/$75, cached $2, writes $25) not modeled.
    inputPricePerMTok: 10,
    outputPricePerMTok: 50,
    cacheReadPricePerMTok: 1,
    cacheWritePricePerMTok: 12.5,
    knowledgeCutoff: '2026-04-30',
    // Superseded by the current Astra flagship (gpt-6.3-astra, one hop — same
    // flagship tier at $8/$40 with a fifth of the cached-input rate). Still
    // served and priceable — just not offered in the picker.
    deprecatedAt: '2026-11-18',
    supersededBy: 'gpt-6.3-astra',
  },
  {
    id: 'gpt-6.2-sol',
    provider: 'openai',
    label: 'GPT-6.2 Sol',
    description: 'OpenAI for complex coding & agentic work',
    // Documented as 1.05M; floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // No 'none' on this model (model page: "The API rejects requests that set
    // reasoning effort to `none`."). All five levels verified accepted with
    // tools on /v1/responses (2026-11-18) — the 'none' rejection's own error
    // message lists exactly these values.
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // temperature → 400 "Unsupported parameter: 'temperature' is not supported
    // with this model" (probed live 2026-11-18).
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    // $10 per 1,000 web_search_call items (pricing page tool table, reasoning
    // models); search-result tokens bill as input.
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier. Cached input is 5% of input like the 6.1 family; >272K
    // band ($4/$15, cached $0.20, writes $5) not modeled.
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 2.5,
    knowledgeCutoff: '2026-06-01',
  },
  {
    id: 'gpt-6.1-sol',
    provider: 'openai',
    label: 'GPT-6.1 Sol',
    description: 'OpenAI for complex coding & agentic work',
    // Documented as 1.05M; floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // No 'none' or 'minimal' on this model (model page, 2026-09-30).
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // Omitted like the rest of the reasoning family; the pre-commit dispatch
    // probe sends the temperature-0 shape.
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier. Cached input is 5% of input (not the 10% of GPT-6);
    // >272K band ($4/$15, cached $0.20, writes $5) not modeled.
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 2.5,
    knowledgeCutoff: '2026-04-30',
    // Superseded by gpt-6.2-sol — the same $2/$10 tier with a newer
    // generation (cutoff Jun 1 2026 vs Apr 30 2026). Still served and
    // priceable — just not offered in the picker.
    deprecatedAt: '2026-11-18',
    supersededBy: 'gpt-6.2-sol',
  },
  {
    id: 'gpt-6.1-terra',
    provider: 'openai',
    label: 'GPT-6.1 Terra',
    description: 'Balanced OpenAI — everyday coding & tool use',
    // Documented as 1.05M; floored to 1M like the other OpenAI entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // Unlike gpt-6.1-sol, the model page lists a 'none' effort (verified
    // 2026-10-27) — tool-less utility calls run with reasoning off.
    supportedEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'medium',
    // Omitted like the rest of the 6.1 family; the pre-commit dispatch probe
    // sends the temperature-0 shape.
    rejectsTemperature: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier. Cached input is 5% of input like gpt-6.1-sol; >272K band
    // ($2/$7.50, cached $0.10, writes $2.50) not modeled.
    inputPricePerMTok: 1,
    outputPricePerMTok: 5,
    cacheReadPricePerMTok: 0.05,
    cacheWritePricePerMTok: 1.25,
    knowledgeCutoff: '2026-06-01',
  },
  {
    id: 'gpt-6-sol',
    provider: 'openai',
    label: 'GPT-6 Sol',
    description: 'OpenAI for complex coding & agentic work',
    // Documented as 1.05M; floored to 1M like the 5.6 entries.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // temperature → 400 "not supported with this model" unless reasoning is
    // off (probed live on /v1/responses 2026-09-26); callers omit it.
    rejectsTemperature: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier. A long-context band above 272K prompt tokens reprices the
    // whole request ($4/$15, cached $0.40, cache writes $5) — not modeled, same
    // as the other >200K tiers.
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 2.5,
    knowledgeCutoff: '2026-04-20',
    // Superseded by gpt-6.2-sol (via gpt-6.1-sol: same $2/$10, cached input
    // $0.10 vs $0.20). Still served and priceable — just not offered in the
    // picker.
    deprecatedAt: '2026-09-30',
    supersededBy: 'gpt-6.2-sol',
  },
  {
    id: 'gpt-6-luna',
    provider: 'openai',
    label: 'GPT-6 Luna',
    description: 'Fast & cheap OpenAI — light tasks & subagents',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // temperature → 400 "not supported with this model" unless reasoning is
    // off (probed live on /v1/responses 2026-09-26); callers omit it.
    rejectsTemperature: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Standard tier; >272K band ($0.20/$0.75, cached $0.02, writes $0.25) not
    // modeled.
    inputPricePerMTok: 0.1,
    outputPricePerMTok: 0.5,
    cacheReadPricePerMTok: 0.01,
    cacheWritePricePerMTok: 0.125,
    knowledgeCutoff: '2026-05-18',
  },
  {
    id: 'gpt-5.6-sol',
    provider: 'openai',
    label: 'GPT-5.6 Sol',
    description: 'OpenAI frontier — the hardest coding & reasoning work',
    // Reported as 1.05M; floored to 1M until the docs state it (understating
    // only makes compaction slightly earlier — overstating risks overflow).
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // temperature → 400 "not supported with this model" unless reasoning is
    // off (probed live on /v1/responses 2026-09-26); callers omit it.
    rejectsTemperature: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // LIST price. OpenAI ran a >20% PROMO from 2026-08-22 ($4/$20, cache read
    // $0.40, cache write $5) until 2026-11-30 — "GPT-5.6 Sol's promotional
    // pricing is available until November 30, 2026" per the pricing page's own
    // footnote (re-read 2026-11-18; it previously said "at least through
    // November 21, 2026"). Billed here at list throughout so metering never
    // under-charges; same policy as the gemini-flash promos. The promo has
    // ended and the page prints this list card again (re-read 2026-12-01
    // 12:37Z — see the OpenAI Sources note), so these are the live rates.
    // models.dev still carries the promo rate; check-model-freshness.mjs
    // carries that as a dated KNOWN_DIVERGENCES entry (through 2026-12-14)
    // rather than as drift.
    inputPricePerMTok: 5,
    outputPricePerMTok: 30,
    // Cached input 0.1× input, cache write 1.25× input (see section note).
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 6.25,
    // The model page's published cutoff (read 2026-12-01 on
    // developers.openai.com/api/docs/models/gpt-5.6-sol). Until then the
    // catalog carried an unpublished best-effort estimate (2026-03-01).
    knowledgeCutoff: '2026-02-16',
    // Superseded by gpt-6-sol ($2/$10 vs $5/$30 list); points one hop to
    // gpt-6.2-sol since 2026-11-18, when gpt-6.1-sol was itself superseded.
    // Still served and priceable — just not offered in the picker.
    deprecatedAt: '2026-09-23',
    supersededBy: 'gpt-6.2-sol',
  },
  {
    id: 'gpt-5.6-terra',
    provider: 'openai',
    label: 'GPT-5.6 Terra',
    description: 'Balanced OpenAI — everyday coding & tool use',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // temperature → 400 "not supported with this model" unless reasoning is
    // off (probed live on /v1/responses 2026-09-26); callers omit it.
    rejectsTemperature: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Repriced 2026-07-30 (20% cut from $2.50/$15).
    inputPricePerMTok: 2,
    outputPricePerMTok: 12,
    // Cached input 0.1× input, cache write 1.25× input (see section note).
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 2.5,
    // The model page's published cutoff (read 2026-12-01 on
    // developers.openai.com/api/docs/models/gpt-5.6-terra). Until then the
    // catalog carried an unpublished best-effort estimate (2026-03-01).
    knowledgeCutoff: '2026-02-16',
    // Superseded by gpt-6.1-terra — the same tier returns at $1/$5. (Pointed
    // at gpt-6.1-sol since 2026-09-30 while GPT-6.x had no Terra id.) Still
    // served and priceable — just not offered in the picker.
    deprecatedAt: '2026-09-23',
    supersededBy: 'gpt-6.1-terra',
  },
  {
    id: 'gpt-5.6-luna',
    provider: 'openai',
    label: 'GPT-5.6 Luna',
    description: 'Fast & cheap OpenAI — light tasks & subagents',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // temperature → 400 "not supported with this model" unless reasoning is
    // off (probed live on /v1/responses 2026-09-26); callers omit it.
    rejectsTemperature: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    // Repriced 2026-07-30 (80% cut from $1/$6).
    inputPricePerMTok: 0.2,
    outputPricePerMTok: 1.2,
    // Cached input 0.1× input, cache write 1.25× input (see section note).
    cacheReadPricePerMTok: 0.02,
    cacheWritePricePerMTok: 0.25,
    // No freeTierRegions: Luna was the free-tier PLAN default 2026-08-18 →
    // 2026-09-10 via this carve-out; the free planner is now `deepseek-flash`
    // (outright freeTier), so the carve-out is removed — a stale one would
    // claim a free-tier relationship Luna no longer has (see deepseek-v4-pro's
    // note for the same removal pattern).
    // The model page's published cutoff (read 2026-12-01 on
    // developers.openai.com/api/docs/models/gpt-5.6-luna). Until then the
    // catalog carried an unpublished best-effort estimate (2026-03-01).
    knowledgeCutoff: '2026-02-16',
    // Superseded by gpt-6-luna ($0.10/$0.50 — half the price).
    deprecatedAt: '2026-09-23',
    supersededBy: 'gpt-6-luna',
  },
  {
    id: 'gpt-5.5',
    provider: 'openai',
    label: 'GPT-5.5',
    description: 'OpenAI flagship — strong coding & tool use',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    // OpenAI default + agentic-coding rec is medium (= M); 'none' is not
    // offered (it disables reasoning outright).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // temperature → 400 "not supported with this model" unless reasoning is
    // off (probed live on /v1/responses 2026-09-26); callers omit it.
    rejectsTemperature: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    inputPricePerMTok: 5,
    outputPricePerMTok: 30,
    // OpenAI auto-caches at no write premium; cached input billed at 0.1× input.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 5,
    knowledgeCutoff: '2025-12-01',
    // Superseded by gpt-5.6-sol (same frontier tier, same $5/$30), and since
    // 2026-09-23 points one hop to the sol line's current generation (gpt-6.2-sol
    // since 2026-11-18). Still listed as current by OpenAI, so it stays
    // priceable — just not offered.
    deprecatedAt: '2026-07-09',
    supersededBy: 'gpt-6.2-sol',
  },
  {
    id: 'gpt-5.4',
    provider: 'openai',
    label: 'GPT-5.4',
    description: 'Affordable OpenAI frontier — strong coding & tool use',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    inputPricePerMTok: 2.5,
    outputPricePerMTok: 15,
    // OpenAI auto-caches at no write premium; cached input billed at 0.1× input.
    cacheReadPricePerMTok: 0.25,
    cacheWritePricePerMTok: 2.5,
    knowledgeCutoff: '2025-08-31',
    // OpenAI still lists gpt-5.4 as current, but gpt-5.6-terra covers this
    // balanced tier for LESS ($2/$12 vs $2.50/$15) — superseded, so the picker
    // offers only the 5.6 generation (this is OUR taxonomy, not OpenAI's
    // deprecations page; the model stays priceable). Points one hop to
    // gpt-6-sol since 2026-09-23, when 5.6-terra was itself superseded, and to
    // the sol line's current generation since 2026-11-18.
    deprecatedAt: '2026-07-28',
    supersededBy: 'gpt-6.2-sol',
  },
  {
    id: 'gpt-5.4-mini',
    provider: 'openai',
    label: 'GPT-5.4 mini',
    description: 'Cheap & fast OpenAI — light coding tasks & subagents',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Tool-less utility calls (commit messages) run with reasoning off. See the
    // field's type docs.
    toolsRequireReasoningOff: true,
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    codeExecutionToolType: 'code_interpreter',
    inputPricePerMTok: 0.75,
    outputPricePerMTok: 4.5,
    // OpenAI auto-caches at no write premium; cached input billed at 0.1× input.
    cacheReadPricePerMTok: 0.075,
    cacheWritePricePerMTok: 0.75,
    knowledgeCutoff: '2025-08-31',
    // Superseded by gpt-5.6-luna, which IS the newer cheap/fast tier and is
    // strictly better on every axis that made this the budget pick: $0.20/$1.20
    // vs $0.75/$4.50 after the 2026-07-30 repricing, and a 1M window vs 400K.
    // Hiding it therefore costs OpenAI no cheap option. Stays priceable. Points
    // one hop to gpt-6-luna since 2026-09-23, when 5.6-luna was superseded.
    deprecatedAt: '2026-08-01',
    supersededBy: 'gpt-6-luna',
  },

  // ---------------------------------------------------------------------------
  // Google
  // Verified: https://ai.google.dev/gemini-api/docs/models
  //           https://ai.google.dev/gemini-api/docs/pricing
  //           https://ai.google.dev/gemini-api/docs/thinking
  // Reasoning control is `thinking_level` (minimal|low|medium|high on 3.x —
  // cannot be fully off; Gemini 4 adds xhigh and drops minimal; gemini-helium
  // offers all five. Combining with legacy thinking_budget returns 400).
  // NOTE: the previous catalog carried a fictional "gemini-3.1-pro" GA id — no
  // such model exists; the pro tier is (still) gemini-3.1-pro-preview. Safe to
  // replace outright: the google bond has never been implemented/wired, so no
  // historical usage can reference the old ids.
  // ---------------------------------------------------------------------------
  {
    id: 'gemini-helium',
    provider: 'google',
    label: 'Gemini Helium',
    description:
      'Google fast efficient model — high-volume tasks, parallel subagents & everyday coding',
    // Verified against https://aistudio.google.com/docs/models/gemini-helium,
    // /docs/pricing, /docs/thinking, /docs/whats-new-gemini-helium,
    // /docs/changelog and the DeepMind model card (2026-12-18).
    contextWindow: 1_048_576,
    // "65,536 (default per request) / up to 1,048,576" via background execution
    // / long decode, which Synthase never requests — the synchronous default
    // is what a maxOutputTokens cap can rely on (same policy as hydrogen).
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level minimal|low|medium|high|xhigh, DEFAULT HIGH — helium adds
    // `minimal` (near-off thinking) to the four levels of hydrogen; the
    // /docs/thinking level table lists exactly these five for this id, and a
    // sixth value is refused live with "Invalid value at
    // 'generation_config.thinking_config.thinking_level'".
    supportedEffortLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // GA 2026-12-18 at $1.50/$7.50 (output includes thinking tokens) — the SAME
    // card as hydrogen: the changelog and what's-new page both say Helium
    // succeeds gemini-4-hydrogen, so it is the flash-tier successor. NO launch
    // promo — flat list rates on both the pricing page and the model page, so
    // no KNOWN_DIVERGENCES entry. Implicit cache reads at $0.075 (0.05× input;
    // implicit caching only, explicit caching unsupported); no write premium
    // and no hourly storage fee. In-range temperature/top_p are IGNORED by the
    // server, not refused: live 2026-12-18, the tool-less temperature-0 call
    // and a forced tool call beside temperature 0 both served, so neither
    // rejectsTemperature nor rejectsForcedToolChoice is set. A real search ran
    // beside a function tool on a streaming request (webSearchRequests = 2,
    // live 2026-12-18).
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 7.5,
    cacheReadPricePerMTok: 0.075,
    cacheWritePricePerMTok: 1.5,
    // Published by the provider, unlike the Gemini 4 ids: the DeepMind model
    // card says "The knowledge cutoff for Gemini Helium is March 2026".
    knowledgeCutoff: '2026-03-01',
  },
  {
    id: 'gemini-4-neon',
    provider: 'google',
    label: 'Gemini 4 Neon',
    description: 'Google mid frontier model — complex engineering, knowledge work & science',
    // Verified against /docs/models/gemini-4-neon (pricing table + specs) +
    // /docs/whats-new-gemini-4-neon (2026-11-23).
    contextWindow: 1_048_576,
    // "65,536 (default synchronous) / up to 1,048,576" via the long-decode
    // feature Synthase never requests — the synchronous default is what a
    // maxOutputTokens cap can rely on (same policy as hydrogen/argon).
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level low|medium|high|xhigh, DEFAULT HIGH — same surface as
    // hydrogen (what's-new page: "It supports four thinking levels: low,
    // medium, high (default), and xhigh"; migration checklist: neon "rejects
    // minimal with an error"). /docs/thinking's level table has not caught
    // up to this id yet — the what's-new page is Google's own and explicit.
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // "Stable" 2026-11-18 at a flat $3.00/$15.00 — a NEW mid tier, not a
    // successor of any carried one: the what's-new page places it "between
    // Gemini 4 Hydrogen and Gemini 4 Carbon for high-frequency complex tasks"
    // ("Use Neon for complex software engineering, knowledge work, and
    // science workflows … Keep Hydrogen as the default for everyday coding").
    // NO launch promo — the model page lists flat rates (like hydrogen, no
    // KNOWN_DIVERGENCES entry). Implicit cache reads at $0.15 (the page's own
    // discount math: 95% off → 5% × $3.00); explicit caching UNSUPPORTED
    // (implicit only); no write premium and no hourly storage fee. Paid tier
    // only (no free tier). In-range temperature/top_p/top_k are silently
    // IGNORED by the server (out-of-range values 400) — not a rejectsTemperature
    // case; the tool-less temperature-0 shape still serves.
    inputPricePerMTok: 3,
    outputPricePerMTok: 15,
    cacheReadPricePerMTok: 0.15,
    cacheWritePricePerMTok: 3,
    // Published by neither Google's pages nor models.dev for this id — carried
    // from the Gemini 4 siblings (argon/hydrogen both carry the models.dev
    // 2026-03 lead) as a best-effort estimate (same carry-forward policy as
    // 3.8-flash carrying 3.7-flash's cutoff).
    knowledgeCutoff: '2026-03-01',
    // NOT superseding anything: neon is a new mid tier. The flash tier's
    // successor is gemini-helium (a cheaper tier, no version number); argon's
    // is carbon in the flagship-reasoning tier; the pro tier stays for the
    // same same-tier reason (see INTENTIONAL_FAMILY_OVERLAPS in
    // lookup.test.ts for the surviving pro-tier exception).
  },
  {
    id: 'gemini-4-hydrogen',
    provider: 'google',
    label: 'Gemini 4 Hydrogen',
    description: 'Google fast agentic model — everyday coding & tool-using agents',
    // Verified against /docs/models/gemini-4-hydrogen + /docs/pricing +
    // /docs/thinking + /docs/whats-new-gemini-4-hydrogen (2026-11-12).
    contextWindow: 1_048_576,
    // "65,536 (default synchronous) / up to 1,048,576" via the long-decode
    // feature Synthase never requests — the synchronous default is what a
    // maxOutputTokens cap can rely on (same policy as gemini-4-argon).
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level low|medium|high|xhigh, DEFAULT HIGH — hydrogen is the
    // model that introduces xhigh; minimal is not supported on Gemini 4
    // (/docs/thinking, verified 2026-11-12).
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // "Stable" 2026-11-12 at $1.50/$7.50 — was the flash-tier successor: Google's
    // own what's-new page called it the "Recommended upgrade from Gemini 3.8
    // Flash and earlier Gemini 3 and 2.5 models". Implicit cache reads at
    // $0.075 (0.05× input, the same Gemini 4 ratio as argon); explicit caching
    // is UNSUPPORTED (implicit only); no write premium and no hourly storage
    // fee. NO launch promo this time — the pricing page lists these as the
    // flat rates (unlike the 3.x-flash launches), so no KNOWN_DIVERGENCES
    // entry is needed.
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 7.5,
    cacheReadPricePerMTok: 0.075,
    cacheWritePricePerMTok: 1.5,
    // Published by neither Google's model page nor /docs/thinking — models.dev
    // reports 2026-03 (lead, not authority), same carry-forward estimate policy
    // as gemini-4-argon.
    knowledgeCutoff: '2026-03-01',
    // Superseded by gemini-helium (2026-12-18): Google's changelog and
    // what's-new page both say Helium succeeds gemini-4-hydrogen — the same
    // $1.50/$7.50 card and $0.075 implicit cache read, with `minimal` added
    // as a fifth thinking level. /docs/deprecations lists no shutdown date
    // for hydrogen, so it is still served upstream and stays priceable.
    deprecatedAt: '2026-12-18',
    supersededBy: 'gemini-helium',
  },
  {
    id: 'gemini-4-carbon',
    provider: 'google',
    label: 'Gemini 4 Carbon',
    description: 'Google flagship reasoning model — deep math, science & long-horizon agents',
    // Verified against https://aistudio.google.com/docs/models/gemini-4-carbon
    // and /docs/pricing (2026-12-16).
    contextWindow: 1_048_576,
    // "65,536 (default synchronous) / up to 1,048,576" via long decode (not
    // requested by Synthase; same synchronous cap as argon/neon/hydrogen).
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level low|medium|high, default medium per /docs/models/gemini-4-carbon.
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // Standard pricing effective 2026-12-01: $4/$20, implicit cache read $0.20
    // (explicit caching unsupported, no write premium).
    inputPricePerMTok: 4,
    outputPricePerMTok: 20,
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 4,
    // Unpublished on Google's model page — carried from models.dev 2026-03 lead,
    // same policy as argon/neon/hydrogen.
    knowledgeCutoff: '2026-03-01',
  },
  {
    id: 'gemini-4-argon',
    provider: 'google',
    label: 'Gemini 4 Argon',
    description: 'Google flagship reasoning model — deep math, science & long-horizon agents',
    // Verified against /docs/models/gemini-4-argon + /docs/thinking (2026-10-14);
    // its deprecation against /docs/deprecations + /docs/changelog +
    // /docs/pricing (2026-12-04).
    contextWindow: 1_048_576,
    // "65,536 (default synchronous) / up to 1,048,576" via the long-decode
    // feature Synthase never requests — the synchronous default is what a
    // maxOutputTokens cap can rely on.
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level low|medium|high, default "On (medium)" per /docs/thinking
    // — no minimal tier on this model.
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // "New Stable" 2026-10-13 — the first Gemini 4 id. LIST price $4/$20 with
    // implicit-cache reads at $0.20. A launch promo ($2/$10, cache read $0.10)
    // ran through 2026-11-30 while this entry stayed at standard list so
    // metering never under-charged. From 2026-12-01 the list rates ARE the
    // provider's rates: "$2.00 through November 30, 2026. $4.00 starting
    // December 1, 2026." (output $10 → $20, implicit cache read $0.10 →
    // $0.20), re-read on the pricing page 2026-12-01 and again 2026-12-04.
    // While models.dev lagged on the promo, a dated KNOWN_DIVERGENCES row in
    // scripts/check-model-freshness.mjs carried that gap; models.dev prints
    // $4/$20/$0.20 since 2026-12-04, so the row is gone.
    // Explicit caching is UNSUPPORTED (implicit only); no write premium and
    // no hourly storage fee.
    inputPricePerMTok: 4,
    outputPricePerMTok: 20,
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 4,
    // Published by neither Google's model page nor /docs/thinking — models.dev
    // reports 2026-03 (lead, not authority), same carry-forward estimate policy
    // as the 3.7/3.8-flash entries.
    knowledgeCutoff: '2026-03-01',
    // NOT superseding anything: argon is the flagship-REASONING tier ($4/$20
    // list, 2.7× the flash card). The flash tier's successor is
    // gemini-helium — a different tier, no family conflict; helium supersedes
    // hydrogen and, through it, 3.5–3.8 Flash. See INTENTIONAL_FAMILY_OVERLAPS
    // in lookup.test.ts for the surviving pro-tier exception (same-tier rule).
    // DEPRECATED by Google 2026-12-01 — the changelog entry "Gemini 4 Argon
    // deprecation"; /docs/deprecations gives shutdown December 15, 2026 and
    // `gemini-4-carbon` as the recommended replacement. "Effective December
    // 15, 2026, … API requests to `gemini-4-argon` will automatically route to
    // `gemini-4-carbon` at Gemini 4 Carbon rates." That is THIS entry's card
    // ($4/$20, implicit cache read $0.20 — "Standard, Batch, Flex, and
    // Priority rates also match"), and "Both models share the same API schema
    // and rate limits" (thinking low|medium|high, default medium, as here), so
    // a turn meters and dispatches the same on either side of the routing;
    // carbon only "can spend more thinking tokens on complex tasks" — more
    // output tokens at the same output rate. Now superseded by gemini-4-carbon
    // (added 2026-12-16; Google shut argon down 2026-12-15 and auto-routes to
    // gemini-4-carbon).
    deprecatedAt: '2026-12-01',
    supersededBy: 'gemini-4-carbon',
  },
  {
    id: 'gemini-3.8-flash',
    provider: 'google',
    label: 'Gemini 3.8 Flash',
    description: 'Google agentic flagship — long-horizon engineering & autonomous agents',
    // Verified against /docs/models/gemini-3.8-flash (2026-09-02) — same limits
    // and capability surface as 3.7-flash.
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level low|medium|high — minimal NOT supported on this model.
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // "New Stable" 2026-09-02. LIST price $1.50/$7.50 — same card as 3.7- and
    // 3.6-flash, and on the same flash-tier launch promo ($0.75/$3.75, cache
    // read $0.075) through 2026-12-31; billed here at standard list so metering
    // never under-charges (identical policy and expiry to the two entries
    // below — see the matching KNOWN_DIVERGENCES entry in
    // scripts/check-model-freshness.mjs).
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 7.5,
    // Gemini context cache: read $0.15/M (0.1× input), no write premium
    // (storage billed separately per hour — not modeled).
    cacheReadPricePerMTok: 0.15,
    cacheWritePricePerMTok: 1.5,
    // Published by neither Google's model page nor models.dev for this id —
    // carried from 3.7-flash (same generation) as a best-effort estimate.
    knowledgeCutoff: '2026-03-01',
    // Superseded within the flash tier — first by gemini-4-hydrogen
    // (2026-11-12, the "Recommended upgrade from Gemini 3.8 Flash" at the same
    // $1.50/$7.50 list price), now pointed one hop to gemini-helium, which
    // succeeded hydrogen on 2026-12-18: supersededBy must target a SELECTABLE
    // model, never a chain. Still served upstream, so it stays priceable.
    deprecatedAt: '2026-11-12',
    supersededBy: 'gemini-helium',
  },
  {
    id: 'gemini-3.7-flash',
    provider: 'google',
    label: 'Gemini 3.7 Flash',
    description: 'Previous Google agentic flagship — complex coding & multi-step execution',
    // Verified against /docs/models/gemini-3.7-flash (2026-08-13).
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level low|medium|high — minimal NOT supported on this model.
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // "New Stable" 2026-08-13. LIST price $1.50/$7.50 — same as 3.6-flash.
    // Google runs a launch promo ($0.75/$3.75, cache read $0.075) through
    // 2026-12-31; billed here at standard list so metering never under-charges
    // (same policy as gpt-5.6-sol's promo card — see the matching
    // KNOWN_DIVERGENCES entry in scripts/check-model-freshness.mjs, expiring
    // 2026-12-31).
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 7.5,
    // Gemini context cache: read $0.15/M (0.1× input), no write premium
    // (storage billed separately per hour — not modeled).
    cacheReadPricePerMTok: 0.15,
    cacheWritePricePerMTok: 1.5,
    // Not on Google's docs — models.dev reports 2026-03 (lead, not authority).
    knowledgeCutoff: '2026-03-01',
    // Superseded within the flash tier (first by 3.8-flash on 2026-09-02, now
    // pointed one hop to gemini-helium — supersededBy must target a
    // SELECTABLE model, never a chain). Still served upstream, so it stays
    // priceable.
    deprecatedAt: '2026-09-02',
    supersededBy: 'gemini-helium',
  },
  {
    id: 'gemini-3.6-flash',
    provider: 'google',
    label: 'Gemini 3.6 Flash',
    description: 'Previous Google agentic flagship — frontier intelligence + grounding',
    // Window/output not on the pricing page — carried over from 3.5-flash;
    // re-verify against /docs/models.
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    // thinking_level assumed unchanged from 3.5-flash (low|medium|high);
    // re-verify against /docs/thinking.
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // GA 2026-07-21 — same input price as 3.5-flash, CHEAPER output ($7.50 vs $9).
    // LIST price $1.50/$7.50. Verified 2026-08-21: the pricing page runs the
    // SAME flash-tier launch promo as 3.7-flash on this id ($0.75/$3.75, cache
    // read $0.075) through 2026-12-31, reverting to list on 2027-01-01; billed
    // here at list so metering never under-charges (identical policy and
    // expiry to the gemini-3.7-flash entry above — see its matching
    // KNOWN_DIVERGENCES entry in scripts/check-model-freshness.mjs).
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 7.5,
    // Gemini context cache: read $0.15/M (0.1× input), no write premium
    // (storage billed separately per hour — not modeled).
    cacheReadPricePerMTok: 0.15,
    cacheWritePricePerMTok: 1.5,
    // Not published — best-effort estimate.
    knowledgeCutoff: '2026-01-01',
    // Superseded by gemini-3.7-flash (2026-08-13) — same flash tier, same list
    // price; Google's own models page now calls 3.6 "previous-generation".
    // Still served upstream, so it stays priceable. Re-pointed to
    // gemini-4-hydrogen on 2026-11-12 when 3.8-flash was itself superseded —
    // supersededBy must target a SELECTABLE model, never a chain. Re-pointed
    // again to gemini-helium on 2026-12-18, when hydrogen was superseded.
    deprecatedAt: '2026-08-13',
    supersededBy: 'gemini-helium',
  },
  {
    id: 'gemini-3.5-flash',
    provider: 'google',
    label: 'Gemini 3.5 Flash',
    description: 'Previous Google agentic flagship — fast, 1M context',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    // thinking_level: default medium (= M); Google recommends high (= L) for
    // advanced coding/multi-step planning. 'minimal' exists below low; no
    // fourth upward tier, so XL is not offered.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // Google publishes NO rate for this id any more: every request to it is
    // served by gemini-3.6-flash (verified 2026-12-22 — see the Sources
    // block), so the entry carries that model's LIST card, $1.50/$7.50 with
    // cache read $0.15. 3.6-flash's launch promo ($0.75/$3.75, cache read
    // $0.075 through 2026-12-31) is billed here at list, the same
    // never-under-charge policy as the gemini-3.6-flash entry above. The
    // output rate was $9.00 until 2026-12-22: 3.5 Flash's own card, which
    // Google took down when it routed the id.
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 7.5,
    // Gemini context cache: read $0.15/M (0.1× input), no write premium
    // (storage billed separately per hour — not modeled).
    cacheReadPricePerMTok: 0.15,
    cacheWritePricePerMTok: 1.5,
    knowledgeCutoff: '2025-01-01',
    // Superseded within the flash tier (first by 3.6-flash on 2026-07-21, now
    // pointed one hop to gemini-helium — supersededBy must target a
    // SELECTABLE model, never a chain). Still served upstream, so it stays
    // priceable.
    deprecatedAt: '2026-07-21',
    supersededBy: 'gemini-helium',
  },
  {
    id: 'gemini-3.1-pro-preview',
    provider: 'google',
    label: 'Gemini 3.1 Pro',
    description: 'Google pro tier — deep reasoning (preview id; no GA id exists)',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 10_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'medium',
    // thinking_level: low|medium|high only (no minimal). Google's API default
    // for this model is high (= L); M offers the cost step-down.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    webSearchToolType: 'google_search',
    webSearchPricePer1k: 14,
    codeExecutionToolType: 'code_execution',
    webFetchToolType: 'url_context',
    // ≤200K-token prompts; >200K bills $4/$18 (tiering not modeled).
    inputPricePerMTok: 2,
    outputPricePerMTok: 12,
    // Gemini context cache: read $0.20/M (≤200K), no write premium (hourly
    // storage not modeled).
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 2,
    knowledgeCutoff: '2025-01-01',
    // NOT superseded despite the lower version number: this is Google's only
    // PRO-tier id (no GA "3.5/3.6 Pro" exists), and the 3.6 flash flagship is a
    // different tier. Superseding it would leave Google with no deep-reasoning
    // option at all — see `ModelDefinition.supersededBy` (same-tier rule).
  },

  // ---------------------------------------------------------------------------
  // xAI (Grok)
  // Verified: https://docs.x.ai/developers/models + /developers/grok-4-7 +
  //           /developers/model-capabilities/text/reasoning (2026-09-30)
  // grok-4.7 is the flagship: 500K ctx, reasoning_effort low|medium|high|xhigh
  // default high ("xhigh is available on grok-4.6 and later"), image input,
  // knowledge cutoff May 2026. grok-4.5 is still served but superseded.
  // grok-4.3 stays served with the BIGGER 1M window (reasoning_effort
  // none|low|medium|high, default low). Max output tokens still not documented
  // for any model (grok-4.7's page says "No text output limit").
  // ---------------------------------------------------------------------------
  {
    id: 'grok-4.7',
    provider: 'xai',
    label: 'Grok 4.7',
    description: 'xAI frontier — coding, agentic tasks & knowledge work',
    contextWindow: 500_000,
    // "No text output limit" per docs.x.ai — conservative cap.
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // reasoning_effort low|medium|high|xhigh, default high (docs.x.ai/developers/
    // grok-4-7). No 'none' tier — the live endpoint 400s on it (2026-09-30).
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'high',
    // Multimodal input (text + images), text out.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Server-side web search. xAI serves it only on its Responses API, where
    // the bond sends a request that carries the search tool; $5 per 1k calls
    // (docs.grok.com/developers/pricing). Ran a real search beside a function
    // tool on a streaming request, live 2026-12-06.
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 5,
    // <200K-token prompts; ≥200K bills 2× ($4/$1.00/$12 — tiering not
    // modeled, same as grok-4.5 and the Gemini 3.1 Pro >200K tier).
    inputPricePerMTok: 2,
    outputPricePerMTok: 6,
    // xAI cached input billed at a flat $0.50/M (up from 4.5's $0.30), no
    // write premium.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 2,
    // Official (docs.x.ai): May 2026.
    knowledgeCutoff: '2026-05-01',
  },
  {
    id: 'grok-4.6',
    provider: 'xai',
    label: 'Grok 4.6',
    description: 'xAI frontier — coding, agentic tasks & knowledge work',
    contextWindow: 500_000,
    // "No text output limit" per docs.x.ai — conservative cap.
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // reasoning_effort low|medium|high|xhigh, default high (xAI's model list
    // `reasoningEffortOptions` for grok-4.6). Same surface as grok-4.7.
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffortLevel: 'high',
    // Multimodal input (text + images), text out.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // <200K-token prompts; ≥200K bills 2× ($4/$1.00/$12 — tiering not modeled).
    inputPricePerMTok: 2,
    outputPricePerMTok: 6,
    // xAI cached input billed at a flat $0.50/M, no write premium.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 2,
    // Official (docs.x.ai/developers/grok-4-6, as of 2026-09-10): February 1, 2026.
    knowledgeCutoff: '2026-02-01',
    // Superseded by grok-4.7 on arrival: same general-purpose Grok line, same
    // list price, window and effort levels, newer weights. Cataloged so a
    // request naming grok-4.6 is priced; never offered in the picker.
    deprecatedAt: '2026-09-30',
    supersededBy: 'grok-4.7',
  },
  {
    id: 'grok-4.5',
    provider: 'xai',
    label: 'Grok 4.5',
    description: 'xAI frontier — coding, agentic tasks & knowledge work',
    contextWindow: 500_000,
    // Max output not documented by xAI — conservative cap.
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    // reasoning_effort low|medium|high, default high (docs.x.ai/developers/
    // grok-4-5) — no 'none' tier on 4.5, unlike 4.3.
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'high',
    // Multimodal input (text + images), text out.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // ≤200K-token prompts; ≥200K bills 2× ($4/$0.60/$12 — tiering not
    // modeled, same as the Gemini 3.1 Pro >200K tier).
    inputPricePerMTok: 2,
    outputPricePerMTok: 6,
    // xAI cached input billed at a flat $0.30/M, no write premium.
    cacheReadPricePerMTok: 0.3,
    cacheWritePricePerMTok: 2,
    // Official (docs.x.ai): 2026-02-01.
    knowledgeCutoff: '2026-02-01',
    // Superseded by grok-4.7: same general-purpose Grok line, same list price
    // and window, newer weights. Stays priceable for saved selections.
    deprecatedAt: '2026-09-30',
    supersededBy: 'grok-4.7',
  },
  {
    id: 'grok-4.3',
    provider: 'xai',
    label: 'Grok 4.3',
    description: 'xAI value tier — fast reasoning, bigger 1M context',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['none', 'low', 'medium', 'high'],
    defaultEffortLevel: 'low',
    // xAI's default (and its own retirement-routing choice for agentic
    // workloads) is low (= M); none (= S) disables reasoning for a true fast
    // mode; step up for hard debugging/architecture turns.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 1.25,
    outputPricePerMTok: 2.5,
    // xAI cached input billed at a flat $0.20/M, no write premium.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 1.25,
    knowledgeCutoff: '2025-12-01',
    // Superseded by grok-4.7 (was grok-4.5 until 2026-09-30): the previous
    // version of the same general-purpose Grok line, not a separately-named
    // tier. It keeps a bigger window (1M vs 500K) and a lower price, which is
    // why it was previously left selectable — but offering two generations of
    // one family is exactly what the picker no longer does. Stays priceable.
    deprecatedAt: '2026-07-28',
    supersededBy: 'grok-4.7',
  },
  {
    id: 'grok-build-0.1',
    provider: 'xai',
    label: 'Grok Build',
    description: 'Agentic coding specialist — fast & cheap (public beta)',
    contextWindow: 256_000,
    // Max output not documented by xAI — conservative cap.
    maxOutputTokens: 64_000,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Reasoning is always on and NOT configurable (reasoning_effort is not
    // honored on grok-build) — successor to grok-code-fast-1 (that slug now
    // auto-routes here).
    thinkingConfigurable: false,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 1,
    outputPricePerMTok: 2,
    // xAI cached input billed at a flat $0.20/M, no write premium.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 1,
    // Not published by xAI — best-effort estimate (grok-4-generation base).
    knowledgeCutoff: '2025-06-01',
    // Niche coding beta; grok-4.5 was the xAI pick while it lived. NOT
    // superseded: its own family (grok-build) has no newer version.
    // DISABLED 2026-11-23: xAI removed the model from the API outright — the
    // live GET /v1/models list (queried with the production key) no longer
    // carries it, every dispatch 404s ("The model grok-build-0.1 does not
    // exist or your team does not have access to it"), and docs.x.ai's
    // sitemap keeps a model page only for grok-4-7. No successor id exists.
    // disabled: removed from selection + the public listing, but getModel()
    // still prices any historical usage. NEVER delete. The supervisor
    // selftest's deliberately-weak target moved to gpt-6-luna the same day
    // (molecule-dev chat-loop-runner DEFAULT_TARGET_MODEL + selftest-live-
    // model.mjs TARGET_MODEL).
    deprecatedAt: '2026-07-28',
    disabled: true,
  },
  {
    id: 'grok-4.20-multi-agent-beta-0309',
    provider: 'xai',
    label: 'Grok 4.20',
    description: 'Older xAI flagship — multi-agent',
    // Current xAI docs list 1M (the old 2M figure is stale). This beta slug is
    // an alias of the canonical grok-4.20-multi-agent-0309 — kept under the
    // original id so saved selections + historical usage stay priceable.
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    // On the multi-agent model reasoning_effort controls AGENT COUNT, not
    // reasoning depth — do not drive it from the effort setting.
    thinkingConfigurable: false,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Repriced by xAI when grok-4.3 launched (was $2/$6).
    inputPricePerMTok: 1.25,
    outputPricePerMTok: 2.5,
    // xAI cached input billed at a flat $0.20/M, no write premium.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 1.25,
    knowledgeCutoff: '2024-11-01',
    deprecatedAt: '2026-04-30',
    // DISABLED, not deleted: xAI rejects this model on the chat-completions
    // endpoint outright — "Multi Agent requests are not allowed on chat
    // completions" (400 on every call, verified live 2026-07-30) — so offering
    // it in the picker only hands users a model that cannot answer. Their API
    // also lists the canonical slug as `grok-4.20-multi-agent-0309` (no
    // `beta-`), with `grok-4.20-0309-reasoning` / `-non-reasoning` as the
    // chat-completions-capable variants if this family is wanted back.
    // Stays in the catalogue so saved selections and past usage remain priceable.
    disabled: true,
  },
  {
    id: 'grok-code-fast-1',
    provider: 'xai',
    label: 'Grok Code',
    description: 'Code specialist — fast & cheap',
    contextWindow: 256_000,
    maxOutputTokens: 64_000,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 0.2,
    outputPricePerMTok: 1.5,
    // xAI cached input billed at a discount (≈0.25× input), no write premium.
    cacheReadPricePerMTok: 0.05,
    cacheWritePricePerMTok: 0.2,
    knowledgeCutoff: '2024-11-01',
    // Deprecated by xAI 2026-05-15 (retires 2026-08-15; the slug auto-routes to
    // grok-build-0.1 until then) — disabled: removed from selection + the
    // public listing, but getModel() still prices any historical usage. NEVER
    // delete.
    disabled: true,
  },

  // ---------------------------------------------------------------------------
  // DeepSeek
  // Verified: https://api-docs.deepseek.com/quick_start/pricing
  //           https://api-docs.deepseek.com/guides/thinking_mode
  //           https://api-docs.deepseek.com/updates/ (re-read 2026-09-10)
  // 2026-09-10: DeepSeek-V4.1-Flash RELEASED (updates page, same day) under the
  // NEW id `deepseek-flash` — "Change the model name to deepseek-flash to call
  // the latest V4.1 Flash model." Its card CUT the flash rates to a third of
  // the 2026-08-16 rise:
  //   flash (V4.1) off-peak miss 0.15 / hit 0.003 / out 0.6  (peak ×2, same
  //   Mon-Fri UTC windows; 1M ctx / 384K out; concurrency 2500)
  // and the announcement claims "native multimodal visual understanding", so
  // the new entry carries supportsVision. It also "outperforms V4 Pro on
  // performance, cost, and speed", and two retirement facts landed with it:
  //   1. V4 Flash + V4 Flash Vision Exp are RETIRED; the legacy ids
  //      `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` are "temporarily
  //      routed" to V4.1 Flash and billed at Flash prices — so the v4-flash
  //      entry below is repriced to the V4.1 card (its id still answers), and
  //      leans on that "temporary" routing until molecule-dev's default ids
  //      move to `deepseek-flash`.
  //   2. From 2026-09-14 12:00 Beijing (04:00 UTC), until V4.1 Pro ships, ALL
  //      `deepseek-v4-pro` requests were to route to V4.1 Flash at Flash
  //      prices. WITHDRAWN before it landed (re-read 2026-09-23): V4 Pro keeps
  //      being served after 2026-09-14 "with the billing method remaining
  //      unchanged", so the staged `scheduledPricing` was deleted.
  // 2026-08-13: V4-Pro GA — and with it the price rise that the "coming soon"
  // note below had been waiting on. It was staged as `scheduledPricing`
  // effective 2026-08-16T16:00Z; that instant has PASSED and the rates are now
  // folded into the base fields, re-verified 2026-08-18 against the live rate
  // card. The card is off-peak/peak with peak exactly 2× off-peak, so it maps
  // onto base rates + `peakPricing` multiplier 2 — which is why the peak
  // windows removed in July come back here rather than as flat rates.
  //   pro   off-peak 0.66 / 1.98, cache hit 0.022  (peak 1.32 / 3.96 / 0.044)
  //   flash off-peak 0.22 / 0.66, cache hit 0.007  (peak 0.44 / 1.32 / 0.014)
  // Cache HITS were the real move — pro 0.003625 → 0.022 (6.1×) off-peak,
  // 0.044 (12.1×) at peak — and agentic input is ~94% cache hits, so effective
  // input cost rose far more than the list prices suggest. Both are free-tier
  // models (flash is `freeTier`, pro is the free-tier planner).
  // The two post-landing re-verifications, both settled 2026-08-18:
  //   1. WEEKDAYS OR DAILY — DAILY on 2026-08-18, WEEKDAYS as of 2026-08-31.
  //      The card now reads "Peak hours are 01:00 - 04:00 and 06:00 - 10:00
  //      UTC, Monday through Friday (all other hours are off-peak)"; on
  //      2026-08-18 the same sentence carried no day qualifier (press coverage
  //      had described them as weekday-only, and it turned out to be right, or
  //      to have become right). That is the case the 2026-08-18 note said would
  //      need the FIELD extended rather than the numbers nudged — so
  //      `peakPricing` windows gained `daysOfWeekUtc` and both entries carry
  //      WEEKDAYS_UTC. Modeling them as daily bills a 2× on ~29 weekend hours a
  //      week that DeepSeek does not charge.
  //   2. THE CN-VS-US DEFAULT — settled per model, and they differ. Post-rise
  //      DeepInfra's US flash rates (0.08/0.18/0.016) are BELOW CN's off-peak
  //      on both input and output, so Flash defaults US; Pro's US re-host still
  //      bills ~2.3× its native card, so Pro stays CN. See each entry.
  // 2026-07-31: DeepSeek-V4-Flash OFFICIAL API launched in public beta — the
  // SAME `deepseek-v4-flash` id now serves the re-post-trained 0731 build
  // (same architecture/size; much stronger agent benchmarks — beats
  // V4-Pro-Preview on Terminal Bench 2.1 / DeepSWE).
  // OpenAI/Anthropic-compatible API; text/code only (no vision); 1M context,
  // 384K max output, automatic context (prompt) caching with ABSOLUTE cache-hit
  // prices (~1/50–1/120 of miss — not the old 0.1× rule). Launch discount made
  // PERMANENT 2026-05-23 (Pro $1.74/$3.48 → $0.435/$0.87), and ENDED by the
  // 2026-08-16 rise above. Thinking now defaults ENABLED upstream and supports tool calling
  // (reasoning_effort: high|max), BUT tool loops in thinking mode must replay
  // assistant reasoning_content on every subsequent request (400 on omission).
  // The bond explicitly sends thinking:{type:"disabled"} — Synthase runs
  // DeepSeek as a non-thinking executor (Sonnet plans; DeepSeek executes).
  // ---------------------------------------------------------------------------
  {
    id: 'deepseek-v4-pro',
    provider: 'deepseek',
    label: 'DeepSeek V4 Pro',
    description: 'Frontier-class — rivals top models at low cost',
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    // Run non-thinking (see section note): the executor tool loop would have to
    // replay reasoning_content across every turn in thinking mode.
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // Off-peak rates; peak is `peakPricing.multiplier` × these (see below).
    inputPricePerMTok: 0.66,
    outputPricePerMTok: 1.98,
    // DeepSeek automatic context cache: absolute cache-hit price ($/M).
    cacheReadPricePerMTok: 0.022,
    // DeepSeek charges no cache-write premium — write bills at input.
    cacheWritePricePerMTok: 0.66,
    // US default (owner policy 2026-12-17: every model offering a US
    // zero-data-retention host defaults to 'us' so prompts and code never go
    // to China by default; native CN stays selectable for users who opt into
    // the cheaper off-peak rate).
    regions: ['us', 'cn'],
    // No freeTierRegions: the free tier stopped planning with this model on
    // 2026-08-14 (minimax-m3 took over — cheaper, and it beat this model on the
    // selection self-test). The carve-out only ever existed to keep the free
    // tier's OWN plan default usable, and `freeTierAllows` checks
    // `FREE_TIER_MODELS[mode] === modelId` before it looks at regions, so
    // leaving it here would widen nothing — it would just claim a free-tier
    // relationship that no longer exists.
    // US = DeepInfra, verified 2026-08-15 via api.deepinfra.com/models/
    // deepseek-ai/DeepSeek-V4-Pro. No cache-write premium (omitted → region
    // input rate). DeepInfra also serves the dated `-0813` snapshot (the
    // official release superseding the preview weights the bare id carries) at
    // IDENTICAL rates — so bumping the molecule-dev us modelMap to it moves no
    // price here; it is a weights decision, not a pricing one.
    regionPricing: {
      us: { inputPricePerMTok: 1.3, outputPricePerMTok: 2.6, cacheReadPricePerMTok: 0.1 },
    },
    // The peak-hour 2× surcharge is ON the rate card and LIVE since
    // 2026-08-16T16:00Z. Peak = 01:00-04:00 and 06:00-10:00 UTC (Beijing
    // business hours) MONDAY THROUGH FRIDAY, at exactly 2× the off-peak rates
    // above. Windows like these were once pre-wired ahead of the card and
    // over-billed every peak-window turn for weeks — hence the rule that they
    // only exist here once the provider's own page shows them, which it now
    // does.
    peakPricing: {
      windows: [
        { startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeekUtc: WEEKDAYS_UTC },
        { startMinuteUtc: 360, endMinuteUtc: 600, daysOfWeekUtc: WEEKDAYS_UTC },
      ],
      multiplier: 2,
      excludedDatesUtc: CHINA_PUBLIC_HOLIDAYS,
      rule: DEEPSEEK_PEAK_RULE,
    },
    // The 2026-09-10 announcement that this id would route to V4.1 Flash at
    // Flash prices from 2026-09-14 was WITHDRAWN: the updates page now reads
    // "we have decided to continue providing API services for DeepSeek V4 Pro
    // after September 14, 2026, with the billing method remaining unchanged",
    // and the pricing page still lists `deepseek-v4-pro` (V4-Pro-0813) at
    // 0.66/1.98, cache hit 0.022 off-peak (both re-read 2026-09-23). So the
    // staged `scheduledPricing` flash card was deleted rather than folded in —
    // the base rates above are what DeepSeek bills. The US `regionPricing` is
    // DeepInfra's own card and was never affected.
    // Not published by DeepSeek — best-effort estimate.
    knowledgeCutoff: '2025-07-01',
    // Was deprecated 2026-09-14 on the expectation that the id would stop
    // being itself (routed to V4.1 Flash). DeepSeek withdrew that routing — V4
    // Pro continues "with the billing method remaining unchanged" (updates
    // page, re-read 2026-09-23) — so it is offered again (owner, 2026-09-23:
    // "keep offering deepseek pro if it is available").
  },
  {
    id: 'deepseek-v4-flash',
    provider: 'deepseek',
    label: 'DeepSeek V4 Flash',
    description: 'Ultra-cheap & fast — economical agentic coding',
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    // Non-thinking (see section note) — also the right tradeoff for a cheap,
    // fast tool-calling executor.
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // freeTier moved to `deepseek-flash` (2026-09-10) together with
    // molecule-dev's default ids — the free tier follows the go-forward
    // evergreen id, not a retired name whose routing DeepSeek calls
    // "temporary". Exactly one model in this catalog may carry freeTier
    // (enforced by lookup.test.ts).
    // The V4.1 Flash card (2026-09-10). This legacy id is RETIRED and
    // "temporarily routed" to V4.1 Flash, billed at Flash prices — so these ARE
    // the rates the id answers with today (they replace the 0.22/0.66/0.007
    // card the same id served from 2026-08-16; same in-place succession as the
    // 2026-07-31 0731 re-post-train). Peak is `peakPricing.multiplier` × these.
    inputPricePerMTok: 0.15,
    outputPricePerMTok: 0.6,
    // DeepSeek automatic context cache: absolute cache-hit price ($/M).
    cacheReadPricePerMTok: 0.003,
    // DeepSeek charges no cache-write premium — write bills at input.
    cacheWritePricePerMTok: 0.15,
    // US (DeepInfra) DEFAULT as of 2026-08-16 — flipped from CN when DeepSeek's
    // rise landed (owner decision 2026-08-14). CN was cheaper on real traffic
    // only because of its cache reads; the rise takes those from $0.0028 to
    // $0.007 (peak $0.014) against DeepInfra's flat $0.015, which is no longer
    // enough to carry the 3.7x CN now loses on BOTH fresh input (0.22 vs 0.06)
    // and output (0.66 vs 0.18). On
    // the agentic mix this model actually serves (~94% cache hits) US is
    // cheaper at EVERY hour: 0.103c/turn flat vs 0.152c off-peak and 0.303c at
    // peak. It is also flat-rate, so free-tier cost stops varying by Beijing
    // business hours. Re-derive if the cache-hit ratio drops much below ~90%,
    // where CN's cheaper reads start winning again. This deliberately splits
    // the plan/execute pair across regions — Pro stays CN because its US
    // re-host is ~2.3x its own native rate even after the rise.
    // Re-derived 2026-09-10 against the repriced CN card: CN's cache hits are
    // now 5× cheaper than the re-host's ($0.003 vs $0.015), so CN wins on
    // blended input (0.0118 vs 0.0177 $/MTok off-peak) — but US wins on output
    // at 0.18 vs 0.6/1.2, and CN only takes a turn whose output is under ~1.4%
    // of its input. At real agentic output ratios (5–25%) US still wins every
    // hour, so the US default holds.
    // MIGRATED 2026-09-10: molecule-dev's default literals (EXECUTOR_MODEL /
    // EXECUTOR_MODEL_CUSTOM / DEFAULT_CHAT_MODEL / COMPACTION_MODEL /
    // COMMIT_MESSAGE_MODEL / FREE_TIER_MODELS.execute) now point at
    // `deepseek-flash` (cn-native). This entry stays selectable — not
    // `supersededBy` — because its US leg (DeepInfra 0731 at $0.06/$0.18 flat,
    // older-but-solid weights DeepInfra keeps serving) is still the cheapest
    // flash serving there is and saved selections should keep working; it is
    // merely hidden from offering via `deprecatedAt`.
    regions: ['us', 'cn'],
    // US = DeepInfra, verified 2026-09-06 against the id the bond actually
    // sends: `deepseek-ai/DeepSeek-V4-Flash-0731`, the official release that
    // supersedes the preview weights still served under the un-dated id
    // (cents_per_input_token 0.000006, cents_per_output_token 0.000018,
    // rate_per_input_token_cached 0.25 → cache read = 0.25 × input).
    // DeepInfra CUT the 0731 input rate 0.08 → 0.06 (cache read 0.016 →
    // 0.015); output held at 0.18. The un-dated `DeepSeek-V4-Flash` id moved
    // the other way (0.09 input, cache 0.2× = 0.018), so the two ids no longer
    // price alike — this entry tracks the dated one the modelMap sends, and the
    // gap widens the case for the US default this model already carries.
    regionPricing: {
      us: { inputPricePerMTok: 0.06, outputPricePerMTok: 0.18, cacheReadPricePerMTok: 0.015 },
    },
    // Peak-hour surcharge live since 2026-08-16T16:00Z, Mon-Fri (see
    // deepseek-v4-pro). It applies to the NATIVE CN card only — this model
    // defaults to the US re-host, which is flat, so most turns never take it.
    peakPricing: {
      windows: [
        { startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeekUtc: WEEKDAYS_UTC },
        { startMinuteUtc: 360, endMinuteUtc: 600, daysOfWeekUtc: WEEKDAYS_UTC },
      ],
      multiplier: 2,
      excludedDatesUtc: CHINA_PUBLIC_HOLIDAYS,
      rule: DEEPSEEK_PEAK_RULE,
    },
    // Not published by DeepSeek — best-effort estimate.
    knowledgeCutoff: '2025-07-01',
    // Retired upstream 2026-09-10 (V4 flash ids; legacy name "temporarily
    // routed" to V4.1 Flash). See the regions note above for why this is
    // deprecatedAt — hidden from offering, still selectable — rather than
    // supersededBy.
    deprecatedAt: '2026-09-10',
  },
  {
    // Released 2026-09-10 (updates page) — the go-forward EVERGREEN flash id.
    // Same rates the repriced legacy entry above carries natively, but under
    // the id DeepSeek actually wants called, with the multimodal surface the
    // announcement claims ("native multimodal visual understanding") and none
    // of the retirement ambiguity of a "temporarily routed" legacy name.
    id: 'deepseek-flash',
    provider: 'deepseek',
    label: 'DeepSeek V4.1 Flash',
    description: 'Newest ultra-cheap & fast flash — vision-capable agentic coding',
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    // High is the default configurable effort (measured across blind full-stack
    // builds: high jumps quality cleanly over low at ~$0.23-$0.25/app while
    // often finishing faster). The explicit `off` selection is
    // a LOCAL toggle, never sent to the vendor as a reasoning_effort value. A
    // project using `low`/`high`/`max` sends that native effort and the
    // bond replays every retained assistant reasoning_content through the tool
    // loop (DeepSeek 400s a thinking-mode request with tools that omits one),
    // which is what makes thinking mode usable on this surface at all.
    //
    // Verified against DeepSeek's own pages (2026-10-22):
    // https://api-docs.deepseek.com/guides/thinking_mode/ (replay obligation)
    // and https://api-docs.deepseek.com/api/create-chat-completion/
    // (thinking.type, reasoning_effort low|high|max; forced tool_choice is
    // rejected in thinking mode — the bond relaxes it). Both serving hosts also
    // ENFORCE the local-toggle split live: a dispatch probe that sent the level
    // verbatim rejected `off` on the native CN endpoint AND on the DeepInfra
    // re-host, listing low/high/max among their accepted variants. The US
    // re-host rides the SAME bond (molecule-dev/api/src/bonds/ai-deepseek.ts),
    // so both regions get this shape unchanged.
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['off', 'low', 'high', 'max'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Free-tier default (moved from deepseek-v4-flash 2026-09-10): the
    // cheapest capable executor on the go-forward id — fast, tool-calling,
    // vision-capable, with high default effort for configurable chat. Serving cost
    // is ~2× the retired US leg on output-heavy turns (CN 0.6/1.2 output vs
    // DeepInfra's flat 0.18) — tiers.ts's free-turn budget math derives from
    // this entry. Exactly one model in this catalog may carry freeTier
    // (lookup.test.ts).
    freeTier: true,
    // Off-peak V4.1 Flash card; peak is `peakPricing.multiplier` × these.
    inputPricePerMTok: 0.15,
    outputPricePerMTok: 0.6,
    // DeepSeek automatic context cache: absolute cache-hit price ($/M).
    cacheReadPricePerMTok: 0.003,
    // DeepSeek charges no cache-write premium — write bills at input.
    cacheWritePricePerMTok: 0.15,
    // US default since 2026-12-17 (owner policy: every model offering a US
    // zero-data-retention host defaults to 'us' so free/default prompts and
    // code never route to China by default). DeepInfra's US re-host
    // (`deepseek-ai/DeepSeek-V4.1-Flash-1214` since 2026-12-15; was the dated
    // `-1017` from 2026-11-12 and the undated `deepseek-ai/DeepSeek-V4.1-Flash`
    // before that; molecule-dev region-model-maps.ts) has been offered since
    // 2026-09-14. Native CN stays selectable as the second region.
    // US = DeepInfra, verified 2026-12-24 on api.deepinfra.com/models/
    // deepseek-ai/DeepSeek-V4.1-Flash-1214 (the list endpoint and the model's
    // public page carry the same block): cents_per_input_token 0.0000098
    // ($0.098/MTok), cents_per_output_token 0.0000294 ($0.294/MTok),
    // rate_per_input_token_cached 0.03 (= $0.00294/MTok), no cache-write
    // premium, `discount: null`, not deprecated, no `replaced_by`.
    // Until 2026-12-17 this id listed $0.20/$0.60/$0.006 beside an open-ended
    // 51% discount (`discount: 0.51`, `discount_ends_at: null`), and metering
    // kept that undiscounted list card under the never-under-charge promo
    // policy. Those discounted rates are now the card's own rates with no
    // discount flag, so the lower card is what the host publishes and bills.
    // (Caching, verified live 2026-12-17 with a real completion call:
    // automatic prefix caching hits cleanly.)
    // This entry is the free-tier default, and `isFreeTierEligible` compares
    // every other model against this card's blended cost, so the cut lowers
    // the free tier's ceiling from $0.001362 to about $0.000667 per
    // representative turn: qwen4-35b-a3b stays the one other model the free
    // tier may select.
    regions: ['us', 'cn'],
    regionPricing: {
      us: { inputPricePerMTok: 0.098, outputPricePerMTok: 0.294, cacheReadPricePerMTok: 0.00294 },
    },
    // Same peak windows as the family — the V4.1 card footnote is verbatim the
    // 2026-08-31 sentence: 01:00-04:00 and 06:00-10:00 UTC, Mon-Fri, ×2.
    peakPricing: {
      windows: [
        { startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeekUtc: WEEKDAYS_UTC },
        { startMinuteUtc: 360, endMinuteUtc: 600, daysOfWeekUtc: WEEKDAYS_UTC },
      ],
      multiplier: 2,
      excludedDatesUtc: CHINA_PUBLIC_HOLIDAYS,
      rule: DEEPSEEK_PEAK_RULE,
    },
    // Not published by DeepSeek — best-effort estimate (family estimate; the
    // V4.1 announcement lists benchmarks but no training cutoff).
    knowledgeCutoff: '2025-07-01',
  },
  {
    // Owner-approved add (✅ 2026-11-23): the experimental VISION variant of
    // V4 Flash. DeepSeek RETIRED these weights natively on 2026-09-10 — the
    // pricing page's footnote (1) (re-read 2026-11-23) says the legacy
    // `deepseek-v4-flash-vision-exp` name "is still accepted, but the
    // corresponding models have been retired, their requests are served by
    // the DeepSeek-V4.1-Flash-1017 model and billed at the Flash price" (the
    // same sentence names DeepSeek-V4.1-Flash-1214 on the 2026-12-15 re-read —
    // the routing target is whichever Flash snapshot is current) — so
    // the only host still serving the actual vision-tuned weights is the
    // DeepInfra US re-host. US-ONLY, the qwen3-coder-plus shape: base rates
    // below are the native reference (the Flash card the routed id bills,
    // off-peak legs), unreachable because every dispatch resolves to the us
    // override — which is also why no `peakPricing` is declared (the native
    // peak windows can never apply to a region that bills DeepInfra's flat
    // card; `priceMultiplierAt` answers 1 wherever a regionPricing override
    // exists). A saved `cn` region choice falls back to us
    // (`effectiveModelRegion`).
    id: 'deepseek-v4-flash-vision-exp',
    provider: 'deepseek',
    label: 'DeepSeek V4 Flash Vision Exp',
    description: 'Experimental vision-tuned V4 Flash — image input, 1M context',
    // Live DeepInfra card (api.deepinfra.com/models/deepseek-ai/
    // DeepSeek-V4-Flash-Vision-Exp, read 2026-11-23): max_tokens 1,048,576,
    // max_output_tokens 262,144 — a 256K output cap, NOT the family's 384K.
    contextWindow: 1_048_576,
    maxOutputTokens: 262_144,
    // Same surface as deepseek-flash: the host card's description says
    // "configurable reasoning effort (low/high/max, or disabled)" and its tags
    // carry can-disable-reasoning — low/high/max are the native values, 'off'
    // is the LOCAL toggle (no thinking block). Default low per the owner's
    // DeepSeek-Flash effort policy (docs/agents/model-catalog-health.md,
    // 2026-10-22).
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['off', 'low', 'high', 'max'],
    defaultEffortLevel: 'low',
    // Card: "supports image input with visual grounding" (tags: multimodal).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native reference — what the routed id bills on DeepSeek's own endpoint
    // (the V4.1 Flash card, off-peak legs; pricing page, 2026-11-23). DeepSeek
    // charges no cache-write premium — write bills at input.
    inputPricePerMTok: 0.15,
    outputPricePerMTok: 0.6,
    cacheReadPricePerMTok: 0.003,
    cacheWritePricePerMTok: 0.15,
    regions: ['us'],
    // US = DeepInfra, verified 2026-12-24 on api.deepinfra.com/models/
    // deepseek-ai/DeepSeek-V4-Flash-Vision-Exp (the list endpoint carries the
    // same block): cents_per_input_token 0.00002156 ($0.2156/MTok),
    // cents_per_output_token 0.00006468 ($0.6468/MTok),
    // rate_per_input_token_cached 0.03181818 × input = $0.00686/MTok, no
    // cache-write premium (omitted → the region input rate), `discount: null`,
    // not deprecated, no `replaced_by`. DeepInfra CUT the card to 49% of the
    // one read 2026-11-23 (0.000044 / 0.000132 → $0.44/$1.32, cache read
    // $0.014), the same cut deepseek-flash's deployment took. NB: like every
    // DeepInfra deployment, cached-token usage is not reported in responses
    // (see glm-5.3-flash), so the cacheRead rate is informational — metering
    // bills full input there.
    regionPricing: {
      us: { inputPricePerMTok: 0.2156, outputPricePerMTok: 0.6468, cacheReadPricePerMTok: 0.00686 },
    },
    // Not published for the retired variant — best-effort family estimate.
    knowledgeCutoff: '2025-07-01',
    // Retired natively 2026-09-10 with the rest of V4 flash (same event that
    // deprecated deepseek-v4-flash) — deprecatedAt, NOT supersededBy: the
    // family's vision-specialist tier, still served (and not marked deprecated)
    // by its only host, so it stays selectable for users who want it while the
    // picker tucks it into "Older models" behind the current vision-capable
    // generation (`deepseek-flash`, cheaper on the same host). models.dev
    // tracks the native retirement and the freshness check warns without this.
    deprecatedAt: '2026-09-10',
  },

  // ---------------------------------------------------------------------------
  // Moonshot (Kimi)
  // Verified: https://platform.kimi.ai/docs/pricing/chat +
  //           /docs/api/models-overview + /docs/guide/kimi-k3-1-pro-quickstart
  //           (2026-10-23, kimi-k3.1-pro add: exact id; $2/$10, cache read
  //           $0.20, cache write $2 (5m, default TTL) / $4 (1h); 1M context;
  //           max_completion_tokens default 131072 / settable 1048576;
  //           text+image+video input; reasoning_effort low|high|max default
  //           max; temperature fixed 1.0; tool_choice 'required' supported;
  //           DeepInfra live-checked — no K3.1 re-host). Earlier:
  //           /docs/models + /docs/guide/use-kimi-k2-thinking-model
  //           (2026-07-28). Re-verified 2026-12-28 for the kimi-k3.2-flash
  //           add: /docs/guide/kimi-k3-2-flash-quickstart +
  //           /docs/guide/use-reasoning-effort + /docs/models +
  //           /docs/api/responses + /docs/pricing/websearch (exact id;
  //           $0.30/$1.20, cache read $0.006, cache write $0.30 (5m, default
  //           TTL) / $0.60 (1h); 1M context; max_completion_tokens default
  //           131072; text+image+video input; reasoning_effort
  //           low|medium|high|xhigh|max default max; temperature fixed 1.0;
  //           tool_choice 'required' supported; search $0.005 per call;
  //           DeepInfra live-checked — no K3.2 Flash re-host).
  // 2026-10-23: K3.1 series released (kimi-k3.1-pro + the -highspeed speed
  // tier, same intelligence at 2-3× the speed). Both variants are cataloged
  // (owner ✅, one card each): the provider's Model Parameter Reference states
  // the k3.1 pair has the SAME constraints as kimi-k3 — reasoning_effort
  // low|high|max (default max), temperature/top_p/n/penalties fixed, and
  // tool_choice 'required' supported. Native-only for now (no DeepInfra
  // re-host yet).
  // 2026-12-28: kimi-k3.2-flash added, Kimi's first Flash tier ($0.30/$1.20,
  // cache read $0.006, cache writes $0.30 for 5m / $0.60 for 1h; 1M context;
  // image + video input; reasoning_effort low|medium|high|xhigh|max, the first
  // Kimi id with five levels). It COMPLEMENTS K3.1 Pro rather than replacing
  // it (the quickstart: "K3.1 Pro remains stronger for complex planning, code
  // review, and demanding tasks"), so it supersedes nothing: the K3.1 pair is
  // the flagship tier and stays selectable (a documented tier split in
  // __tests__/lookup.test.ts INTENTIONAL_FAMILY_OVERLAPS). Native-only:
  // DeepInfra listed no K3.2 Flash re-host.
  // The same day the web search flag came OFF the K3.1 pair and is not set on
  // K3.2 Flash: through the bond no search ran any more, and with the request
  // shape that makes it run, 6 of 18 (K3.2 Flash) and 10 of 18 (K3.1 Pro)
  // search turns at effort high ended with no answer (see kimi-k3.1-pro).
  // The moonshot bond now supports PRESERVED THINKING (ChatMessage.reasoning →
  // reasoning_content replay through tool loops), which unblocked the two
  // previously-excluded models: kimi-k3 (2026-07-16 flagship — 2.8T MoE, 1M
  // ctx, forced thinking, reasoning_effort low|high|max default max upstream)
  // and kimi-k2.7-code (coding flagship — forced thinking, no depth knob).
  // kimi-k2.x thinking stays on/off only; the bond disables it for those by
  // default (KIMI_REASONING_EFFORT env tunes it).
  // EVERY moonshot entry declares `regions` explicitly. A model that omits the
  // field defaults to `['us']` (effectiveModelRegion), which would route it to
  // the bare `moonshot` bond — DeepInfra when its key is set — with an id that
  // host has never heard of, i.e. a 404 at dispatch. The freshness gate's
  // region-re-host coverage check fails on exactly that (a us-region moonshot
  // model missing from the bond's modelMap).
  // ---------------------------------------------------------------------------
  {
    id: 'kimi-k3.2-flash',
    provider: 'moonshot',
    // Verified 2026-12-28 on platform.kimi.ai (docs/guide/
    // kimi-k3-2-flash-quickstart, docs/api/models-overview, docs/guide/
    // use-reasoning-effort, docs/pricing/chat, docs/models, docs/api/responses
    // and docs/pricing/websearch), then live on api.moonshot.ai the same day.
    // Same fixed sampling as the rest of the K3 series (the parameter
    // reference names this id): temperature is fixed at 1.0 ("passing any
    // other value returns an error"), and a tool-less call with temperature 0
    // answered 400 "invalid temperature: only 1 is allowed for this model".
    // Callers omit it. tool_choice 'required' is supported (the reference
    // lists auto / none / required for this id, and a forced call answered a
    // tool call live), so no rejectsForcedToolChoice. Only a NAMED tool choice
    // is refused (400 "tool_choice 'specified' is incompatible with thinking
    // enabled"), as on every K3 model, and Synthase never sends one.
    rejectsTemperature: true,
    label: 'Kimi K3.2 Flash',
    description:
      "Moonshot's fast, low-cost Flash tier for high-volume agent work (1M context, image and video input)",
    contextWindow: 1_000_000,
    // Docs (quickstart, "Important limits"): max_completion_tokens defaults to
    // 131072 and can be set up to 1048576. Cap at the documented default like
    // the other K3 entries, so a request never reserves the whole window for
    // output.
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking is FORCED ON ("K3.2 Flash always has thinking mode enabled";
    // the quickstart's FAQ on turning it off: "You can't"). Depth rides
    // reasoning_effort on FIVE levels, low|medium|high|xhigh|max, where
    // kimi-k3 and the K3.1 pair take three (parameter reference + Reasoning
    // Effort guide). Each of the five served live 2026-12-28 on
    // /v1/chat/completions and beside a web search on /v1/responses. The bond
    // forwards a level only for an id that documents it (src/effort.ts): the
    // endpoint answers an undocumented level with 200 and ignores it, which
    // would run the turn at the upstream default, max.
    // Upstream default is max. The quickstart says the model "tends to
    // overthink at max" and to keep everyday work on low, medium or high. We
    // default to high like the other K3 entries: the top of the everyday range.
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffortLevel: 'high',
    // Text + image + video input (the quickstart's vision section: base64 or
    // an ms:// file id; public image URLs are not accepted).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Verified 2026-12-28 on platform.kimi.ai/docs/pricing/chat (K3 series
    // table) and restated in the quickstart: $0.30/$1.20 flat across the full
    // 1M window ("billing is not tiered by context length"), cached input
    // $0.006. Cache writes are billed by TTL: $0.30 (5m, the default tier when
    // no TTL is set) / $0.60 (1h). cacheWritePricePerMTok carries the default
    // 5m tier, the convention of the other K3 entries.
    inputPricePerMTok: 0.3,
    outputPricePerMTok: 1.2,
    cacheReadPricePerMTok: 0.006,
    cacheWritePricePerMTok: 0.3,
    // Native-only: DeepInfra had no K3.2 Flash re-host on 2026-12-28 (its live
    // /models/list shows Kimi-K3 and Kimi-K3.1-Pro, and the detail page
    // /models/moonshotai/Kimi-K3.2-Flash answered 404), so no regionPricing and
    // no bond modelMap entry (a us-region moonshot model missing from the map
    // would 404 at dispatch).
    regions: ['cn'],
    // NO web search. Moonshot documents `web_search` on its Responses API for
    // this id (docs/api/responses) and bills it at $0.005 per call, but a live
    // search turn is not a working capability today (probed 2026-12-28, see
    // kimi-k3.1-pro for the same measurement): with a function tool beside the
    // search tool and reasoning_effort high, 6 of 18 turns came back
    // `completed` holding only a web_search_call and a reasoning item, with no
    // message and no text. It stays off until a search turn answers reliably.
    // Not published — best-effort estimate: the same release-to-cutoff lag
    // the K3.1 entries carry (released 2026-12-22).
    knowledgeCutoff: '2026-07-01',
  },
  {
    id: 'kimi-k3.1-pro',
    provider: 'moonshot',
    // Same parameter constraints as kimi-k3 (provider's own Model Parameter
    // Reference, api/models-overview, names the k3.1 pair): temperature is
    // fixed at 1.0 upstream — "passing any other value returns an error" — so
    // callers omit it. tool_choice 'required' IS supported (their FAQ names
    // kimi-k3.1-pro, kimi-k3.1-pro-highspeed and kimi-k3 as supporting it),
    // so no rejectsForcedToolChoice.
    rejectsTemperature: true,
    label: 'Kimi K3.1 Pro',
    description:
      "Moonshot's most capable flagship — same intelligence as the highspeed tier at half the price",
    contextWindow: 1_000_000,
    // Docs (guide/kimi-k3-1-pro-quickstart): max_completion_tokens defaults to
    // 131072 and is settable up to 1048576 (the full window). Cap at the
    // documented default so a request never reserves the whole window for
    // output and leaves room for a real prompt.
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking is FORCED ON (K3 family); depth rides reasoning_effort
    // low|high|max, upstream default max — we default to high like kimi-k3 so
    // agentic loops aren't pinned to the slowest/most expensive tier.
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Text + image (base64 / ms:// file id) + video input — the quickstart's
    // vision section; the highspeed tier shares this API surface.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Verified 2026-10-23 on platform.kimi.ai/docs/pricing/chat (K3 series
    // table): $2/$10, cached input $0.20. Cache writes are billed by TTL —
    // $2 (5m, the default tier when no TTL is set) / $4 (1h);
    // cacheWritePricePerMTok carries the default 5m tier, matching the
    // kimi-k3 / kimi-k3.1-pro-highspeed entries' convention.
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 2,
    // Native-only: released 2026-10-23 and DeepInfra (live
    // api.deepinfra.com/v1/openai/models, checked same day) still lists only
    // Kimi-K3 and Kimi-K2.6 — no K3.1 re-host, so no regionPricing and no
    // bond modelMap entry (a us-region moonshot model missing from the map
    // would 404 at dispatch).
    regions: ['cn'],
    // NO web search since 2026-12-28. This entry and the highspeed one were
    // flagged on 2026-12-06 after a real search ran beside a function tool
    // through the bond. Re-probed 2026-12-28: through the bond as it stood no
    // search ran at all (Moonshot's Responses endpoint had stopped searching
    // for a message whose content is a bare string, the shape the bond sent; 0
    // of about 20 sends on this model), and once the bond sends the content
    // parts the endpoint does search for, the turn is not reliable: with a
    // function tool beside the search tool, 10 of 18 turns at reasoning_effort
    // high (the catalog default) and 2 of 18 at low came back `completed`
    // holding only a web_search_call and a reasoning item, with no message and
    // no text. The vendor's own quickstart says "Web search is being updated
    // and is not recommended for production workflows in the near term". Off
    // until a search turn answers reliably; the bond's Responses transport
    // (src/responses.ts) is kept and live-tested for that.
    // Not published — best-effort estimate (mirrors the highspeed entry: same
    // weights generation, same intelligence).
    knowledgeCutoff: '2026-05-01',
  },
  {
    id: 'kimi-k3.1-pro-highspeed',
    provider: 'moonshot',
    // Same parameter constraints as kimi-k3 (provider's own Model Parameter
    // Reference, api/models-overview, names the k3.1 pair): temperature is
    // fixed at 1.0 upstream — "passing any other value returns an error" — so
    // callers omit it. tool_choice 'required' IS supported (their FAQ names
    // kimi-k3.1-pro, kimi-k3.1-pro-highspeed and kimi-k3 as supporting it),
    // so no rejectsForcedToolChoice.
    rejectsTemperature: true,
    label: 'Kimi K3.1 Pro Highspeed',
    description:
      'Newest Moonshot flagship, speed tier — same intelligence as K3.1 Pro at 2-3× the speed',
    contextWindow: 1_000_000,
    // Docs (guide/kimi-k3-1-pro-quickstart): max_completion_tokens defaults to
    // 131072 and is settable up to 1048576 (the full window). Cap at the
    // documented default so a request never reserves the whole window for
    // output and leaves room for a real prompt.
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking is FORCED ON (K3 family); depth rides reasoning_effort
    // low|high|max, upstream default max — we default to high like kimi-k3 so
    // agentic loops aren't pinned to the slowest/most expensive tier.
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Text + image + video input — same vision API surface as kimi-k3.1-pro
    // (the only documented difference of the highspeed tier is speed).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Verified 2026-10-23 on platform.kimi.ai/docs/pricing/chat: $4/$20,
    // cached input $0.20. Cache writes are billed by TTL — $4 (5m, the
    // default tier when no TTL is set) / $8 (1h); cacheWritePricePerMTok
    // carries the default 5m tier, matching the kimi-k3 entry's convention.
    inputPricePerMTok: 4,
    outputPricePerMTok: 20,
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 4,
    // Native-only: released 2026-10-23 and DeepInfra (live
    // api.deepinfra.com/v1/openai/models, checked same day) still lists only
    // Kimi-K3 and Kimi-K2.6 — no K3.1 re-host, so no regionPricing and no
    // bond modelMap entry (a us-region moonshot model missing from the map
    // would 404 at dispatch).
    regions: ['cn'],
    // NO web search since 2026-12-28, for the reasons measured on
    // kimi-k3.1-pro (the same Responses endpoint serves both ids).
    // Not published — best-effort estimate.
    knowledgeCutoff: '2026-05-01',
  },
  {
    id: 'kimi-k3',
    provider: 'moonshot',
    // Native Moonshot host: temperature 0 → 400 "invalid temperature: only 1 is
    // allowed for this model" (probed 2026-09-23); callers omit it.
    rejectsTemperature: true,
    label: 'Kimi K3',
    description: 'Moonshot flagship — 2.8T open weights, 1M context, multimodal',
    contextWindow: 1_000_000,
    // Docs (guide/kimi-k3-quickstart, re-read 2026-10-23): max_completion_tokens
    // defaults to 131072, settable up to 1048576 — the old "not documented"
    // 65K conservative cap was stale. Same cap as the k3.1 entries.
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking is FORCED ON; depth rides reasoning_effort (low|high|max). The
    // upstream default is max — we default to high so agentic loops aren't
    // pinned to the slowest/most expensive tier unless the user asks for it.
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Text + image + video input.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 3,
    outputPricePerMTok: 15,
    // Automatic context cache: absolute cache-hit price ($0.30/M = 0.1× input).
    cacheReadPricePerMTok: 0.3,
    cacheWritePricePerMTok: 3,
    // US default = DeepInfra, verified 2026-08-13 against
    // api.deepinfra.com/models/moonshotai/Kimi-K3: cents_per_input_token
    // 0.000285 → $2.85/MTok, cents_per_output_token 0.001425 → $14.25/MTok,
    // rate_per_input_token_cached 0.1 → cache read $0.285/MTok, and
    // rate_per_input_token_cache_write null → no write premium (the omitted
    // cache-write field falls back to the region's input rate).
    // Re-verified 2026-10-11 on the same page: rates unchanged, deployment
    // NOT deprecated (unlike Kimi-K2.7-Code — see that entry). Cheaper than
    // Moonshot native on every axis, which is why US leads (see the
    // cheapest-default-region invariant in __tests__/lookup.test.ts).
    // The host serves the full 1M context, unquantized, and returns
    // reasoning_content while accepting reasoning_effort — probed live
    // 2026-08-13 — so the preserved-thinking tool loop works there unchanged.
    regions: ['us', 'cn'],
    regionPricing: {
      us: { inputPricePerMTok: 2.85, outputPricePerMTok: 14.25, cacheReadPricePerMTok: 0.285 },
    },
    // Not published — best-effort estimate.
    knowledgeCutoff: '2026-01-01',
    // Superseded by kimi-k3.1-pro (2026-10-23): the K3.1 series is the new
    // flagship generation — the provider's own models page calls kimi-k3 the
    // "prior flagship" and kimi-k3.1-pro "Kimi's most capable flagship to
    // date" (same intelligence as the highspeed tier at half the price, so the
    // base tier is the true successor of the old flagship). Kept priceable
    // and dispatchable on both regions.
    deprecatedAt: '2026-10-23',
    supersededBy: 'kimi-k3.1-pro',
  },
  {
    id: 'kimi-k2.7-code',
    provider: 'moonshot',
    // Native Moonshot host (probed 2026-09-23): temperature 0 → 400 "only 1 is
    // allowed"; and tool_choice 'required' → 400 "incompatible with thinking
    // enabled" — thinking cannot be turned off on this model, so a forced tool
    // call goes out as `auto` (request-shape.ts).
    rejectsTemperature: true,
    rejectsForcedToolChoice: true,
    label: 'Kimi K2.7 Code',
    description: 'Moonshot coding specialist — token-efficient agentic coding',
    contextWindow: 262_144,
    maxOutputTokens: 65_535,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking forced on, NO depth knob (reasoning_effort unsupported here) —
    // the bond sends neither param and replays reasoning_content.
    thinkingConfigurable: false,
    // Coding model — vision not documented; conservative.
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 0.95,
    outputPricePerMTok: 4,
    // Automatic context cache: absolute cache-hit price ($0.19/M = 0.2× input).
    cacheReadPricePerMTok: 0.19,
    cacheWritePricePerMTok: 0.95,
    // Native-only since 2026-10-11. DeepInfra DEPRECATED the K2.7-Code
    // deployment on 2026-09-29 (its own model page: replaced_by
    // moonshotai/Kimi-K3) and it rotted exactly the way re-host ids do: a live
    // 2026-10-11 probe got HTTP 200 in under a second, then NO content for
    // 221 s, and the chunks came back labeled model "moonshotai/Kimi-K3" —
    // the replacement served under the deprecated id. Dropped, not remapped:
    // silently serving the 4× -pricier flagship under the coding model's name
    // and rate card is worse than not offering US. Native (cn) verified live
    // the same day — all three Synthase request shapes OK.
    regions: ['cn'],
    // Not published — best-effort estimate.
    knowledgeCutoff: '2025-10-01',
    // DISABLED 2027-01-01: Moonshot retired the K2 series at end of December
    // 2026 as announced — live GET https://api.moonshot.ai/v1/models lists
    // only K3 / K3.1 / K3.2 ids, and native dispatch 404s ("Not found the
    // model kimi-k2.7-code or Permission denied"). DeepInfra already dropped
    // its US deployment on 2026-09-29, so no host serves it. Disabled, never
    // deleted: historical usage stays priceable and saved selections resolve
    // forward to Kimi's current cheaper tier (kimi-k3.2-flash).
    deprecatedAt: '2026-07-28',
    disabled: true,
    supersededBy: 'kimi-k3.2-flash',
  },
  {
    id: 'kimi-k2.6',
    provider: 'moonshot',
    // Native Moonshot host moved K2.6 to fixed temperatures — the parameter
    // reference says "1.0 thinking / 0.6 non-thinking", and a live
    // 2026-10-23 probe of the plain shape (temperature 0) got 400 "invalid
    // temperature: only 0.6 is allowed for this model". Callers omit it.
    rejectsTemperature: true,
    label: 'Kimi K2.6',
    description: 'Multimodal agent — strong sequential tool use',
    contextWindow: 262_144,
    // Output shares the 256K context window (max_tokens default 32K upstream);
    // practical cap.
    maxOutputTokens: 65_535,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking is on/off only (default on upstream; the bond disables it by
    // default for the executor loop — tune via KIMI_REASONING_EFFORT).
    thinkingConfigurable: false,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native platform.kimi.ai pricing (the old $0.68/$3.41 was OpenRouter's
    // blended third-party rate).
    inputPricePerMTok: 0.95,
    outputPricePerMTok: 4,
    cacheReadPricePerMTok: 0.16,
    cacheWritePricePerMTok: 0.95,
    // US-only since 2027-01-01: Moonshot retired K2 natively at end of
    // December 2026 (live GET /v1/models omits kimi-k2.6 and cn dispatch 404s
    // "Not found the model kimi-k2.6 or Permission denied"), while DeepInfra
    // US (moonshotai/Kimi-K2.6) still serves all three Synthase shapes live
    // (verified 2027-01-01).
    regions: ['us'],
    regionPricing: {
      us: { inputPricePerMTok: 0.75, outputPricePerMTok: 3.5, cacheReadPricePerMTok: 0.15 },
    },
    knowledgeCutoff: '2025-04-01',
    // Superseded by the current selectable Kimi flagship — kept priceable.
    deprecatedAt: '2026-07-28',
    supersededBy: 'kimi-k3.1-pro',
  },
  {
    id: 'kimi-k2.5',
    provider: 'moonshot',
    label: 'Kimi K2.5',
    description: 'Older Kimi — strong sequential tool use',
    contextWindow: 262_144,
    maxOutputTokens: 65_535,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking on/off only; no preserved-thinking support upstream.
    thinkingConfigurable: false,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native platform.kimi.ai pricing.
    inputPricePerMTok: 0.6,
    outputPricePerMTok: 3,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 0.6,
    // US default (DeepInfra bills below native here). Verified 2026-08-01.
    regions: ['us', 'cn'],
    regionPricing: {
      us: { inputPricePerMTok: 0.45, outputPricePerMTok: 2.25, cacheReadPricePerMTok: 0.07 },
    },
    knowledgeCutoff: '2024-04-01',
    // Two generations behind. `supersededBy` names the current selectable Kimi
    // flagship rather than the also-superseded k2.6/k3, so a saved selection
    // resolves forward in one hop. Moonshot RETIRED kimi-k2.5 on 2026-08-31 —
    // platform.kimi.ai/docs/models says calls 404, and a live 2026-09-10
    // dispatch probe confirmed the native host refusing it. The DeepInfra
    // re-host still answered inference on 2026-09-10 but is DELISTED from its
    // model catalog (detail page 404, /models/list unpruned) — borrowed time.
    // Disabled, never deleted: historical usage stays priceable and saved
    // selections still resolve forward.
    deprecatedAt: '2026-04-01',
    disabled: true,
    supersededBy: 'kimi-k3.1-pro',
  },

  // ---------------------------------------------------------------------------
  // MiniMax
  // Verified: https://platform.minimax.io/docs/guides/models-intro
  //           https://platform.minimax.io/docs/guides/pricing-paygo.md
  //           https://platform.minimax.io/docs/guides/text-generation.md
  //           https://platform.minimax.io/docs/api-reference/text-chat-openai.md
  // minimax-m4 (2026-12-03) is the flagship: 1M context, multimodal
  // (text+image+video in), ALWAYS thinks and tunes depth via
  // reasoning_effort (low…max). m3.1-flash (2026-10-19) behaves the same way
  // and is the cheap tier — the successor of the M2.x line (MiniMax routes
  // retired M2.x plan traffic to it). minimax-m3 (2026-06-01) is a legacy
  // model since M4 shipped: 1M context (≥512K guaranteed), multimodal,
  // thinking adaptive|disabled (no budget / effort levels) — Synthase ran it
  // non-thinking like the DeepSeek executors; with thinking on, reasoning
  // must be carried through tool loops. m2.7 thinking CANNOT be disabled
  // upstream.
  //
  // DO NOT ADD MiniMax-M4-Highspeed (catalog id minimax-m4-highspeed) UNTIL THE
  // ENDPOINT SERVES IT. It is deliberately absent, not overlooked. MiniMax
  // documents it as "High-speed version of MiniMax-M4 with the same
  // performance and ~2–3x output speed. Pay-as-you-go only", but live it
  // rejects every request for the model — a tool-carrying turn included
  // (probed on our own key, every Synthase shape through the minimax bond at
  // 2026-12-15 00:19 +02:00, then as raw calls at 00:33 and 00:37):
  //   POST https://api.minimax.io/v1/chat/completions
  //   {"model":"minimax-m4-highspeed","messages":[…],"tools":[…]} → 400
  //   "invalid params, unknown model 'MiniMax-M4-Highspeed' (2013)"
  // The same 400 for the native spelling `MiniMax-M4-Highspeed`, and on
  // /v1/responses and /anthropic/v1/messages too, while MiniMax-M4 answered
  // 200 beside every call on the same key and GET /v1/models lists no
  // M4-Highspeed. An entry would fail every Synthase turn on it (the
  // glm-5.3-flash lesson), so it is withheld. It becomes addable the day the
  // endpoint answers 200: the bond already routes the id (modelLine reads the
  // `minimax-m4` prefix as the `effort` line, which MiniMax's model matrix says
  // this model shares), the facts to carry are in the Sources note dated
  // 2026-12-15, and it is the SAME generation as minimax-m4 at twice the price
  // — a speed tier like the kimi K3.1 pair — so it supersedes nothing and
  // needs no family-overlap entry.
  // ---------------------------------------------------------------------------
  {
    id: 'minimax-m4',
    provider: 'minimax',
    label: 'MiniMax M4',
    description: 'Flagship — 1M context, multimodal, tunable effort',
    contextWindow: 1_000_000,
    // Upstream recommends 128K max_completion_tokens; the hard max is 256K
    // (half of M3's and M3.1-Flash's 512K — text-chat-openai reference).
    maxOutputTokens: 131_072,
    // ALWAYS thinks — live 2026-12-04 on api.minimax.io: thinking {type:
    // "disabled"} → 400 'model "MiniMax-M4" requires adaptive thinking;
    // thinking.type="disabled" (including reasoning.effort=none) is not
    // allowed (2013)', and reasoning_effort "none" → 400 too. Depth is tuned
    // with reasoning_effort low|medium|high|xhigh|max — all five returned 200
    // with tools on the same probe. The bond sends adaptive + the resolved
    // level and never a disabled flag.
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    // API default is max (MiniMax's own Claude Code guide sets it too). Same
    // balanced choice as M3.1-Flash: MiniMax's guidance is to LOWER the effort
    // level rather than wish thinking off — high is the default, xhigh/max
    // for capability-sensitive turns.
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Server-side web search. MiniMax serves it only on its Responses API,
    // where the bond sends a request that carries the search tool; "$0.01 /
    // request" (platform.minimax.io/docs/pricing/overview). Ran a real search
    // beside a function tool on a streaming request, live 2026-12-06.
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    // No pins. Probed live 2026-12-04 on the native endpoint: a forced
    // tool_choice is ENFORCED ('required' and a named function both ended in
    // finish_reason "tool_calls"), temperature 0 is accepted, and an
    // image_url part is accepted.
    inputPricePerMTok: 0.8,
    outputPricePerMTok: 3.1,
    cacheReadPricePerMTok: 0.05,
    // No cache-write line item exists for any MiniMax model (billing is new
    // input + cache hit + output only — prompt-caching page, 2026-12-04), so
    // cache writes bill at the input rate.
    cacheWritePricePerMTok: 0.8,
    // No US re-host exists yet (not on DeepInfra at verification time) —
    // pinned to the native host like m3.1-flash.
    regions: ['cn'],
    // Not published by MiniMax, and there is no chat template to read it
    // from — the weights are not released yet ("we will continue to
    // open-source the model weights", minimax.io/blog/m4). Carried forward
    // from the line's last published cutoff: M3.1-Flash's official HF chat
    // template still says "Knowledge cutoff: January 2026".
    knowledgeCutoff: '2026-01-01',
  },
  {
    id: 'minimax-m3.1-flash',
    provider: 'minimax',
    label: 'MiniMax M3.1 Flash',
    description: 'Fast multimodal MiniMax — always-on thinking, tunable effort',
    contextWindow: 1_000_000,
    // Upstream recommends 128K max_completion_tokens (hard max 512K), same as
    // M3 (text-chat-openai reference).
    maxOutputTokens: 131_072,
    // ALWAYS thinks: thinking {type:"disabled"} → 400 "requires adaptive
    // thinking", and reasoning_effort "none" is rejected too (docs + live
    // probe 2026-10-19). Depth is tuned with reasoning_effort
    // low|medium|high|xhigh|max — the bond sends adaptive + the resolved
    // level and never a disabled flag.
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    // API default is max; MiniMax's own latency guidance is to LOWER the
    // effort level rather than wish thinking off — high is the balanced
    // default, xhigh/max for capability-sensitive turns.
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Server-side web search, on the same Responses endpoint and at the same
    // per-request price as minimax-m4 ("$0.01 / request",
    // platform.minimax.io/docs/pricing/overview). Ran a real search beside a
    // function tool on a streaming request, live 2026-12-06.
    webSearchToolType: 'web_search',
    webSearchPricePer1k: 10,
    inputPricePerMTok: 0.15,
    outputPricePerMTok: 0.6,
    cacheReadPricePerMTok: 0.015,
    // No cache-write line item exists for any MiniMax model (billing is new
    // input + cache hit + output only — prompt-caching page, 2026-10-19), so
    // cache writes bill at the input rate.
    cacheWritePricePerMTok: 0.15,
    // No US re-host exists yet (open weights released 2026-10-19; not on
    // DeepInfra at verification time) — pinned to the native host like m2.5.
    regions: ['cn'],
    // Not published by MiniMax — M3's HF-template-verified cutoff carried
    // forward as the floor (this model shipped 4 months after M3).
    knowledgeCutoff: '2026-01-01',
  },
  {
    id: 'minimax-m3',
    provider: 'minimax',
    label: 'MiniMax M3',
    description: 'Agentic flagship — 1M context, multimodal, great value',
    contextWindow: 1_048_576,
    // Upstream recommends 128K max_tokens (hard max 512K).
    maxOutputTokens: 131_072,
    // Run non-thinking (the bond sends thinking:{type:"disabled"} for M3);
    // native control is adaptive|disabled only — no depth levels.
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // ≤512K-token prompts; >512K bills 2× (tiering not modeled).
    inputPricePerMTok: 0.3,
    outputPricePerMTok: 1.2,
    cacheReadPricePerMTok: 0.06,
    // M3 cache-write price not published — M2.7's rate (≥ input as required).
    cacheWritePricePerMTok: 0.375,
    // US default. DeepInfra list matches native; only the cache write differs
    // (no premium → region input rate). Verified 2026-08-01.
    regions: ['us', 'cn'],
    // No freeTierRegions: the free tier stopped planning with this model on
    // 2026-08-18 (gpt-5.6-luna took over as FREE_TIER_MODELS.plan). It had been
    // the free planner since 2026-08-14, taking over from deepseek-v4-pro@cn.
    // The carve-out only ever existed to keep the free tier's OWN plan default
    // usable, and `freeTierAllows` checks `FREE_TIER_MODELS[mode] === modelId`
    // before it looks at regions, so leaving it here would widen nothing — it
    // would just claim a free-tier relationship that no longer exists.
    regionPricing: {
      // Verified 2026-08-14 against api.deepinfra.com/models/MiniMaxAI/MiniMax-M3
      // (cache read = 0.2 × input). Was 0.3/1.2/0.06 — DeepInfra had repriced
      // and nothing noticed, because the freshness gate's re-host check only
      // covered deepseek and moonshot until this date.
      us: { inputPricePerMTok: 0.28, outputPricePerMTok: 1.1, cacheReadPricePerMTok: 0.056 },
    },
    // From the official HF chat template ("Knowledge cutoff: January 2026").
    knowledgeCutoff: '2026-01-01',
    // Superseded by minimax-m4 — the same flagship tier. MiniMax moved M3 to
    // "Legacy Models" on its models page the day M4 shipped (2026-12-03).
    // Still served on both hosts and priceable — just not offered in the
    // picker.
    deprecatedAt: '2026-12-03',
    supersededBy: 'minimax-m4',
  },
  {
    id: 'minimax-m2.7',
    provider: 'minimax',
    label: 'MiniMax M2.7',
    description: 'Agentic productivity — strong value for coding',
    contextWindow: 204_800,
    maxOutputTokens: 196_608,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking is ALWAYS ON for M2.x (cannot be disabled) — no depth control.
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native platform repriced (was $0.25/$1.00).
    inputPricePerMTok: 0.3,
    outputPricePerMTok: 1.2,
    cacheReadPricePerMTok: 0.06,
    cacheWritePricePerMTok: 0.375,
    // US default (DeepInfra still bills the pre-reprice rate). Verified
    // 2026-08-01.
    regions: ['us', 'cn'],
    regionPricing: {
      us: { inputPricePerMTok: 0.25, outputPricePerMTok: 1, cacheReadPricePerMTok: 0.05 },
    },
    knowledgeCutoff: '2025-09-01',
    // Superseded by minimax-m3.1-flash — MiniMax's own successor for the M2.x
    // line (M/Token plan traffic to M2.5/M2.7 is auto-routed there). Closed to
    // new users 2026-10-19; retired upstream 2026-11-18.
    // DISABLED 2026-12-07: no region serves M2.7 any more. Native: MiniMax's
    // FAQ (platform.minimax.io/docs/faq/models) carries a "MiniMax M2.5 and
    // M2.7 Model Retirement Notice" — "Once retired, API requests to these
    // models will no longer work" — and lists MiniMax-M2.7 under "Retired
    // Models"; live the same day api.minimax.io/v1/chat/completions answers 404
    // 'The model "MiniMax-M2.7" is no longer available. (2069)'. US: DeepInfra
    // has deprecated the mapped deployment — api.deepinfra.com/models/
    // MiniMaxAI/MiniMax-M2.7 reports `replaced_by: MiniMaxAI/MiniMax-M3`, and a
    // one-token call to the M2.7 id returned 200 labelled
    // `MiniMaxAI/MiniMax-M3`, the replacement served under the retired id and
    // its rate card (the kimi-k2.7-code shape of 2026-10-11). Regions and
    // rates stay so historical usage prices; the model itself is gone.
    // disabled, not deleted. Found while committing an unrelated catalog
    // change: the pre-commit dispatch probe failed minimax-m2.5 next to it.
    disabled: true,
    deprecatedAt: '2026-07-28',
    supersededBy: 'minimax-m3.1-flash',
  },
  {
    id: 'minimax-m2.5',
    provider: 'minimax',
    label: 'MiniMax M2.5',
    description: 'Older MiniMax — strong value for coding',
    contextWindow: 196_608,
    maxOutputTokens: 196_608,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking always on for M2.x — no depth control.
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    inputPricePerMTok: 0.3,
    outputPricePerMTok: 1.2,
    cacheReadPricePerMTok: 0.03,
    cacheWritePricePerMTok: 0.375,
    // No US re-host exists (not on DeepInfra) — pinned to native China.
    regions: ['cn'],
    knowledgeCutoff: '2025-01-01',
    // Superseded by minimax-m3.1-flash (same hand-off as m2.7 — MiniMax routes
    // retired M2.x plan traffic there; closed to new users 2026-10-19, retired
    // upstream 2026-11-18).
    // DISABLED 2026-12-07: the calls it was kept priceable for have stopped
    // answering. platform.minimax.io/docs/faq/models carries a "MiniMax M2.5
    // and M2.7 Model Retirement Notice" — "Once retired, API requests to these
    // models will no longer work" — and lists MiniMax-M2.5 under "Retired
    // Models"; live the same day api.minimax.io/v1/chat/completions answers 404
    // 'The model "MiniMax-M2.5" is no longer available. (2069)', while a
    // one-token call to MiniMax-M3.1-Flash on the same key returned 200, and
    // the pay-as-you-go price page (pricing-paygo) no longer lists it.
    // Native-only — no US re-host exists — so no region serves it. disabled,
    // not deleted: getModel() still prices its historical usage. Found by the
    // pre-commit dispatch probe of an unrelated catalog commit, which probes
    // the entry nearest a staged hunk.
    disabled: true,
    deprecatedAt: '2026-03-18',
    supersededBy: 'minimax-m3.1-flash',
  },

  // ---------------------------------------------------------------------------
  // Alibaba (Qwen)
  // Verified: https://www.alibabacloud.com/help/en/model-studio/deep-thinking
  //           https://www.alibabacloud.com/help/en/model-studio/qwen-coder
  //           https://www.alibabacloud.com/help/en/model-studio/model-pricing
  //           https://www.alibabacloud.com/help/en/model-studio/regions
  //           https://www.alibabacloud.com/help/en/model-studio/context-cache
  //           https://www.alibabacloud.com/help/en/model-studio/explicit-cache-qwen4
  //           https://www.alibabacloud.com/help/en/model-studio/qwen4-max
  //           https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max
  //           https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash
  //           https://www.alibabacloud.com/help/en/model-studio/qwen3-7-max
  //           https://openrouter.ai/qwen/qwen3.7-max
  // CACHE PRICES live on the per-model pages (slugs with DASHES — the dotted
  // spelling 404s), which print Input, Input(Implicit Cache), Explicit Cache
  // Creation and Explicit Cache Read per region and scope; the model-pricing
  // page's tables carry no cache column. Each entry carries the WRITE price of
  // the explicit cache (the bond's marker bills every turn there) and the
  // READ price as the cache-hit input price, the higher of the page's two hit
  // prices (the Sources block has the rule and the 2026-12-07 readings).
  // qwen4-max (2026-11-16) is the agentic flagship, succeeding qwen3.8-max —
  // multimodal (Text+Image+Video input) on BOTH hosts this generation. Hybrid
  // thinking uses enable_thinking (default ON) + thinking_budget (token cap) —
  // a real budget param, so effort scales the budget. (Qwen4-Max also exposes a
  // native reasoning_effort low|high|xhigh, but the alibaba bond speaks only
  // the budget form, so the catalog models effort as scaled budgets like the
  // 3.x flagships.) The qwen3-coder models are NON-thinking.
  // NATIVE prices — the card billed for region `cn` — are the US (Virginia)
  // region's GLOBAL-deployment-scope rows of Alibaba's model-pricing page.
  // That is where a `cn` turn runs: the alibaba bond's default host is
  // dashscope-us.aliyuncs.com (Virginia) and production's workspace is in the
  // Global service deployment scope — both read live 2026-12-07; the evidence
  // is on the qwen4-max entry. Alibaba publishes a second, region-pinned card
  // per model (Singapore "International" / Virginia "United States", about 6%
  // to 33% higher): the catalog carried it for every model until 2026-12-07,
  // qwen3.7-max still does (see its entry — correcting it needs a
  // default-region decision), and models.dev still mirrors it for the three
  // Qwen3 models. Bill at list; the 50% qwen3.7-max promo is not priced.
  //
  // Third-party models listed under Alibaba on models.dev that our Global-scope
  // Alibaba endpoint (dashscope-us.aliyuncs.com) does not serve (the first four
  // probed live 2026-12-16, venti-ultra and venti-max on 2026-12-25, always
  // HTTP 404 "Model not exist." / model_not_found; MindLab models are Singapore
  // International-only and our US/Global key returns 401 on dashscope-intl;
  // kimi-k3.1-pro-prime is absent from Alibaba's pricing page):
  // DO NOT ADD kimi-k3.1-pro-prime — 404 model_not_found on dashscope-us (2026-12-16)
  // DO NOT ADD mindlab/macaron-v1.1-coding-venti — 404 model_not_found on dashscope-us; Singapore International-only (2026-12-16)
  // DO NOT ADD mindlab/macaron-v1.1-venti — 404 model_not_found on dashscope-us; Singapore International-only (2026-12-16)
  // DO NOT ADD mindlab/macaron-v1.1-venti-pro — 404 model_not_found on dashscope-us; Singapore International-only (2026-12-16)
  // DO NOT ADD mindlab/macaron-v1.1-venti-ultra: 404 model_not_found on dashscope-us; Singapore International-only (2026-12-25)
  // DO NOT ADD mindlab/macaron-v1.1-venti-max: 404 model_not_found on dashscope-us; Singapore International-only (2026-12-25)
  // ---------------------------------------------------------------------------
  // qwen4-35b-a3b (2026-12-04): open-weight 35B/3B sparse MoE with 1M context,
  // multimodal input (text+image+video), and hybrid thinking. Served natively
  // on dashscope-us (Virginia Global $0.057/$0.339) and re-hosted on DeepInfra
  // US (Qwen/Qwen4-35B-A3B at $0.06/$0.36).
  {
    id: 'qwen4-35b-a3b',
    provider: 'alibaba',
    label: 'Qwen4 35B-A3B',
    description: 'Alibaba fast MoE tier — 1M context, multimodal, hybrid thinking',
    // Model page (verified 2026-12-16): context 1,000,000; max input 991K
    // (983K thinking); max output 128K non-thinking / 256K thinking. Kept at
    // 131,072 (non-thinking cap), matching qwen4-max.
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['4K', '8K', '16K', '32K'],
    defaultEffortLevel: '8K',
    effortBudgetTokens: { '4K': 4000, '8K': 8000, '16K': 16000, '32K': 32000 },
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native card = US (Virginia) Global scope on alibabacloud.com/help/en/
    // model-studio/qwen4-35b-a3b (verified 2026-12-16): $0.057/$0.339, cache
    // hit $0.003, explicit 5m cache creation $0.071.
    inputPricePerMTok: 0.057,
    outputPricePerMTok: 0.339,
    cacheReadPricePerMTok: 0.003,
    cacheWritePricePerMTok: 0.071,
    // US default since 2026-12-17 (owner policy: every model offering a US
    // zero-data-retention host defaults to 'us' over Chinese-parented native
    // endpoints). DeepInfra US ($0.06/$0.36/$0.003, no cache-write premium) is
    // ~4.4% above Alibaba DashScope Virginia Global ($0.057/$0.339/$0.003,
    // write $0.071); native stays selectable as 'cn'.
    regions: ['us', 'cn'],
    // US = DeepInfra (Qwen/Qwen4-35B-A3B), verified 2026-12-16 against
    // api.deepinfra.com/models/Qwen/Qwen4-35B-A3B: $0.06/$0.36, cache read
    // 0.05× input = $0.003, no write premium, not deprecated.
    regionPricing: {
      us: { inputPricePerMTok: 0.06, outputPricePerMTok: 0.36, cacheReadPricePerMTok: 0.003 },
    },
    // Not published by Alibaba — same Qwen4 generation policy as qwen4-max.
    knowledgeCutoff: '2026-08-01',
  },
  // qwen4-max (2026-11-16) succeeds qwen3.8-max as the agentic flagship,
  // priced BELOW it: $1.413/$4.24 on the Global card every native region bills
  // under (the US re-host bills the same; the region-pinned card is
  // $1.5/$4.5). Same hybrid thinking mechanism as the 3.x series.
  {
    id: 'qwen4-max',
    provider: 'alibaba',
    label: 'Qwen4 Max',
    description: 'Alibaba agentic flagship — 1M context, multimodal, hybrid thinking',
    // Model page (verified 2026-11-17): context 1,000,000; max input 991,808
    // (983,616 thinking); max output 131,072 (262,144 in thinking mode); max
    // chain-of-thought 262,144. Kept at the non-thinking output figure —
    // understating only shortens completions.
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['4K', '8K', '16K', '32K'],
    defaultEffortLevel: '8K',
    effortBudgetTokens: { '4K': 4000, '8K': 8000, '16K': 16000, '32K': 32000 },
    // Multimodal on BOTH hosts this generation: the model page lists
    // Text/Image/Video input in every region, and the DeepInfra re-host's own
    // record tags the id multimodal + input-video (Qwen3.8-Max's re-host
    // carried no such tags — that is why vision stayed false there).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native card = the US (Virginia) region's GLOBAL-scope row of the
    // model-pricing page, verified 2026-12-07 (model page + pricing page, EN
    // and ZH; the ZH page shows the same split in yuan — 10/30 Global against
    // 10.938/32.813 region-pinned). Why that row: a `cn` turn dispatches to
    // the alibaba bond's default host dashscope-us.aliyuncs.com (US Virginia;
    // production sets no DASHSCOPE_BASE_URL), and the deployment scope of the
    // workspace behind the key decides which row it is billed at. Production's
    // workspace is Global — read live from inside the production API process
    // the same day: its key is served the ids the pricing page offers in
    // Virginia only under Global (qwen3.8-max-0902, qwen3.7-max-2026-05-20,
    // qwen3.7-max-2026-06-08, qwen-plus, kimi-k3.1-pro, glm-5.1, …) and a
    // one-token call to qwen3.8-max-0902 completed. Until 2026-12-07 this
    // entry carried the region-pinned Singapore "International" card
    // ($1.5/$4.5) on the belief that the bond called that endpoint; it never
    // did — the bond's default has been the Virginia host since 2026-04-09 —
    // so every native turn was metered about 6% above Alibaba's bill.
    // models.dev moved to the Global card between 2026-12-04 and 2026-12-07
    // (Alibaba did not reprice: the 2026-11-27 archived pricing page shows
    // both rows), which is the drift the model-health gate flagged.
    //
    // Cache: a request carrying the bond's system-block cache_control marker
    // is billed on Alibaba's EXPLICIT cache — live 2026-12-07 on this model
    // and the three Qwen3 siblings below (usage reports cache_type
    // "ephemeral" and cache_creation_input_tokens on the first request,
    // cached_tokens on the repeat). explicit-cache-qwen4, rewritten
    // 2026-12-03, says so: the marker "works the same way as
    // prompt_cache_breakpoint". The 2026-11-24 probe that found the marker
    // staying in implicit mode no longer holds, so writes are NOT free.
    //  - Write: $1.767 — "Cache creation (5m)" on the provider's own
    //    model-pricing page for US (Virginia), read off its 2026-11-20 edition
    //    (the citation is in the Sources block). explicit-cache-qwen4 words it
    //    as "approximately 125% of the input token price", which agrees before
    //    the page rounds: the Global input is 10 yuan (printed $1.413), so
    //    12.5 yuan is $1.7667. (1h creation is $2.827; the bond sends no TTL,
    //    so every turn writes the 5-minute entry.)
    //  - Read: $0.071 — the same table's "Explicit/implicit cache hit", one
    //    price for both cache modes. Until 2026-12-07 this carried $0.075, the
    //    Singapore International hit (5% of the region-pinned input); the live
    //    page had dropped its cache tables, which kept the row open in the
    //    gate until the archived one was read.
    // The alibaba bond reports the written tokens (cacheCreationInputTokens)
    // since 2026-12-07, so the write price is what a native turn is metered at.
    inputPricePerMTok: 1.413,
    outputPricePerMTok: 4.24,
    cacheReadPricePerMTok: 0.071,
    cacheWritePricePerMTok: 1.767,
    regions: ['us', 'cn'],
    // US = DeepInfra (Qwen/Qwen4-Max), verified 2026-11-17 against
    // api.deepinfra.com/models/Qwen/Qwen4-Max: $1.413/$4.24, cache read
    // 0.0502477× input = $0.071, no write premium (omitted → region input).
    // The host's live model list carries exactly one qwen4 id — no dated
    // snapshot sibling — and the entry is not deprecated.
    // Re-verified 2026-11-24: same card live ($1.413/$4.24, read $0.071, no
    // write premium, not deprecated, multimodal + input-video tags). The
    // native card carries the same three rates since 2026-12-07; DeepInfra's
    // are live-verified by the model-health gate every run.
    regionPricing: {
      us: { inputPricePerMTok: 1.413, outputPricePerMTok: 4.24, cacheReadPricePerMTok: 0.071 },
    },
    // Not published by Alibaba — best-effort estimate for the Qwen4 generation
    // (released 2026-11-16).
    knowledgeCutoff: '2026-08-01',
  },
  // qwen3.8-max (GA 2026-08-03) succeeded qwen3.7-max as the agentic flagship,
  // priced BELOW it at $2/$6 on the Singapore international card (CNY
  // 14.988/44.965; $1.65/$4.951 on the Global card the native region bills
  // under since 2026-12-07). Same hybrid thinking mechanism as the 3.7 series
  // (enable_thinking default ON + thinking_budget; preserve_thinking
  // supported). Cache: explicit-cache billing, per the entry.
  // Superseded by qwen4-max (2026-11-16): same tier at a LOWER list price on
  // both hosts. Still served upstream, so it stays priceable — just not
  // offered.
  {
    id: 'qwen3.8-max',
    provider: 'alibaba',
    label: 'Qwen3.8 Max',
    description: 'Alibaba agentic flagship — 1M context, hybrid thinking',
    contextWindow: 1_000_000,
    // Alibaba's public pages don't state a max-output figure; models.dev says
    // 131,072 — kept at the 3.7-max figure until the provider publishes one
    // (understating only shortens completions; overstating would error).
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['4K', '8K', '16K', '32K'],
    defaultEffortLevel: '8K',
    effortBudgetTokens: { '4K': 4000, '8K': 8000, '16K': 16000, '32K': 32000 },
    // The provider's own model page DOES list Image/Text/Video input (checked
    // 2026-08-28, superseding the earlier "text generation only" reading of the
    // model catalog page). Kept false anyway: this model's DEFAULT region is the
    // DeepInfra US re-host, which serves it as `text-generation` — vision is not
    // offerable where it actually dispatches. Native-only qwen3.8-flash below
    // carries the flag.
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native card = the US (Virginia) region's GLOBAL-scope row of the
    // model-pricing page, verified 2026-12-07 (yuan 12/36 on the ZH page; the
    // region-pinned rows are $2/$6, yuan 14.988/44.965 — the card this entry
    // carried until that day as "Singapore international"). The `cn` region
    // bills here because it dispatches to the bond's default host
    // dashscope-us.aliyuncs.com under production's Global-scope workspace; the
    // evidence is on the qwen4-max entry.
    inputPricePerMTok: 1.65,
    outputPricePerMTok: 4.951,
    // Cache: the bond's system-block cache_control marker is billed on the
    // EXPLICIT cache (live 2026-12-07, see qwen4-max). Both prices are printed
    // for US (Virginia), Global scope on the model page (alibabacloud.com/help/
    // en/model-studio/qwen3-8-max), the row this native card is:
    //  - Write: Explicit Cache Creation $2.063 — the context-cache doc's
    //    "125% of the standard input unit price".
    //  - Read: $0.206 — "Input (cache hit)", the implicit-cache price. The
    //    same table prints Explicit Cache Read $0.137, what a marker
    //    request's hits are billed at; the cache-hit price is the higher of
    //    the two and is the one carried, so a request on either cache mode is
    //    never under-metered (the rule is in the Sources block). Until
    //    2026-12-07 this carried $0.25, the Singapore International rate read
    //    2026-08-28; models.dev still carries that one, so the field is a
    //    recorded divergence in check-model-freshness.mjs.
    cacheReadPricePerMTok: 0.206,
    cacheWritePricePerMTok: 2.063,
    regions: ['us', 'cn'],
    // US = DeepInfra (Qwen/Qwen3.8-Max), verified 2026-08-14 against
    // api.deepinfra.com/models/ (cache read = 0.1248 x input). ABSENT until then:
    // every US turn was metered at Alibaba's native rates while running on
    // DeepInfra, and the model 404'd outright because the bond's modelMap had
    // never been updated past qwen3.7-max.
    regionPricing: {
      us: { inputPricePerMTok: 1.65, outputPricePerMTok: 4.951, cacheReadPricePerMTok: 0.206 },
    },
    // Not published by Alibaba — best-effort estimate.
    knowledgeCutoff: '2026-04-01',
    deprecatedAt: '2026-11-16',
    supersededBy: 'qwen4-max',
  },
  {
    id: 'qwen3.8-flash',
    provider: 'alibaba',
    label: 'Qwen3.8 Flash',
    description: 'Alibaba cheap tier — 1M context, multimodal, hybrid thinking',
    // Model page: context window 1,000,000; max input 991,808 (983,616 in
    // thinking mode); max chain-of-thought 262,144; max output 131,072.
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    // Same hybrid-thinking mechanism as qwen3.8-max — the deep-thinking doc
    // lists the "Qwen3.8 Flash series" as hybrid with thinking ON by default,
    // and thinking_budget applies — so effort scales the budget identically.
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['4K', '8K', '16K', '32K'],
    defaultEffortLevel: '8K',
    effortBudgetTokens: { '4K': 4000, '8K': 8000, '16K': 16000, '32K': 32000 },
    // Model page lists Image / Text / Video input. Unlike qwen3.8-max this one
    // has no US re-host to lose it to — it only ever dispatches to the native
    // host, which serves the multimodal surface.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Native card = the US (Virginia) region's GLOBAL-scope row of the
    // model-pricing page, verified 2026-12-07: $0.113 / $0.382 (the
    // region-pinned "United States" row is $0.15 / $0.47, the card this entry
    // carried until that day as "Singapore international"). This model has
    // only the native region, so every turn bills here — on the bond's default
    // host dashscope-us.aliyuncs.com under production's Global-scope
    // workspace; the evidence is on the qwen4-max entry. Until 2026-12-07
    // each turn was metered about a third above Alibaba's input bill.
    inputPricePerMTok: 0.113,
    outputPricePerMTok: 0.382,
    // Cache: the bond's system-block cache_control marker is billed on the
    // EXPLICIT cache (live 2026-12-07, see qwen4-max). The context-cache doc
    // publishes NEITHER ratio for this model ("The cache creation price is
    // not 125% of the standard input unit price, and the cache hit price is
    // not 10% ... either; the ratios also vary by region"); the model page
    // prints the prices per region and scope (alibabacloud.com/help/en/
    // model-studio/qwen3-8-flash). US (Virginia), Global scope — the row
    // every turn of this native-only model bills under:
    //  - Write: Explicit Cache Creation $0.177. Until 2026-12-07 this stayed
    //    at 1× input ($0.113) for want of a published figure, under-stating
    //    every native write. models.dev carries $0.20, the Singapore
    //    International creation price, so the field is a recorded divergence
    //    in check-model-freshness.mjs.
    //  - Read: $0.014 — "Input(Implicit Cache)"; the same table's Explicit
    //    Cache Read is also $0.014, so the cache mode makes no difference.
    //    Until 2026-12-07 this carried $0.016, the Singapore International
    //    rate read 2026-08-28 — models.dev's figure too, so it is a recorded
    //    divergence as well.
    cacheReadPricePerMTok: 0.014,
    cacheWritePricePerMTok: 0.177,
    // No US re-host exists — DeepInfra serves Qwen3.8-Max, Qwen3.8-27B and
    // Qwen3.8-2.4T-A95B but returns "model not found" for Qwen/Qwen3.8-Flash
    // (checked 2026-08-28), so this is pinned to the native host and bills the
    // card above. ALIBABA_US_MODEL_MAP therefore needs no entry.
    regions: ['cn'],
    // Not published by Alibaba — best-effort estimate, same 3.8 generation as
    // qwen3.8-max.
    knowledgeCutoff: '2026-04-01',
  },
  {
    id: 'qwen3.7-max',
    provider: 'alibaba',
    label: 'Qwen3.7 Max',
    description: 'Alibaba agentic flagship — 1M context, hybrid thinking',
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // enable_thinking + thinking_budget: a controllable token budget → effort
    // scales the budget (no native level names).
    thinkingConfigurable: true,
    supportedEffortLevels: ['4K', '8K', '16K', '32K'],
    defaultEffortLevel: '8K',
    effortBudgetTokens: { '4K': 4000, '8K': 8000, '16K': 16000, '32K': 32000 },
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // NOT corrected on 2026-12-07, deliberately. Verified that day on the
    // model-pricing page (the rates) and the model page (the cache prices):
    // the Global-scope row a `cn` turn actually bills under is $1.65 / $4.951,
    // with explicit cache read $0.165 (10% of input) and creation $2.063
    // (125%) — below this card on every axis, and below the US re-host's too
    // (api.deepinfra.com/models/Qwen/Qwen3.7-Max, read the same day: $2.5 /
    // $7.5 / $0.5). The catalog's rule is that the cheapest region leads
    // (`regions[0]`), so carrying those rates means moving `cn` ahead of `us`,
    // which changes where the model dispatches by default — an owner decision
    // (every default-region change in this file's history was made on its own
    // rationale), not a price fix's side effect.
    // Until it is made this stays the region-pinned card ($2.5 / $7.5, read
    // 2026-08-01 as "Singapore international"). Every column of it is above
    // what a native turn is billed: the entry is deprecated and not offered,
    // its default region is the US re-host, and a `cn` turn is billed on the
    // explicit cache (live 2026-12-07, see qwen4-max), where creation is 125%
    // of the Global input.
    inputPricePerMTok: 2.5,
    outputPricePerMTok: 7.5,
    // Cache prices of the card held, printed for its scope on the model page
    // (alibabacloud.com/help/en/model-studio/qwen3-7-max: US (Virginia),
    // "Scope: US"; Singapore International prints the same card):
    //  - Read: Input (Implicit Cache) $0.50 — 20% of input, as carried since
    //    2026-08-01. The same table's Explicit Cache Read is $0.25; the higher
    //    cache-hit price is the one carried, so a request on either cache mode
    //    is never under-metered (the rule is in the Sources block).
    //  - Write: Explicit Cache Creation $3.125 — 125% of input, the general
    //    ratio the context-cache doc gives (this model is not on its exception
    //    list). Until 2026-12-07 this was 1× input, what a write costs on the
    //    implicit cache; the bond's marker bills it on the explicit one, so
    //    every native write was under-priced.
    cacheReadPricePerMTok: 0.5,
    cacheWritePricePerMTok: 3.125,
    // US default; `regionPricing.us` below is that host's card.
    regions: ['us', 'cn'],
    // US = DeepInfra, verified 2026-08-14 (cache read = 0.2 x input). Superseded,
    // but still priceable for historical usage, so its region rates must be real.
    regionPricing: {
      us: { inputPricePerMTok: 2.5, outputPricePerMTok: 7.5, cacheReadPricePerMTok: 0.5 },
    },
    // Not published by Alibaba — best-effort estimate.
    knowledgeCutoff: '2026-01-01',
    // Superseded (GA 2026-08-03) and now pointed one hop forward at qwen4-max
    // (2026-11-16): same tier and mechanism, each generation CHEAPER at list
    // ($2/$6 then $1.413/$4.24 on the Global card the native region bills
    // under, against this id's region-pinned $2.50/$7.50 — see the price
    // comment for why its own Global card is not carried). Still served
    // upstream (the 50%-off promo runs on this id), so it stays priceable — it
    // is just not offered.
    deprecatedAt: '2026-08-03',
    supersededBy: 'qwen4-max',
  },
  {
    id: 'qwen3-coder-plus',
    provider: 'alibaba',
    label: 'Qwen3 Coder Plus',
    description: 'Coding specialist — 1M context',
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    // Qwen3-Coder models support ONLY non-thinking mode (no thinking control
    // at all) — the previous "configurable thinking" entry was wrong.
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // DashScope international list rate, flat across input tiers (the old
    // $0.65/$3.25 was OpenRouter's promo rate). Unreachable for dispatch since
    // the native retirement below — kept as the native reference the re-host
    // rates in regionPricing are read against.
    inputPricePerMTok: 1,
    outputPricePerMTok: 5,
    // Implicit context cache: read 0.2× input, no write premium.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 1,
    // US re-host ONLY since 2026-10-10: DashScope RETIRED the id — the native
    // compatible-mode endpoint 404s "Model not exist." on every request shape
    // and the id is absent from the endpoint's own /v1/models list (only
    // qwen3-coder-flash remains of the coder family; the help-center model page
    // still describes the id — docs lag the endpoint). A saved cn region
    // choice now falls back to us (effectiveModelRegion). DeepInfra rates
    // re-verified 2026-10-10 against api.deepinfra.com/models: in $0.30,
    // out $1, cache read 0.3333× input = $0.10.
    regions: ['us'],
    regionPricing: {
      us: { inputPricePerMTok: 0.3, outputPricePerMTok: 1, cacheReadPricePerMTok: 0.1 },
    },
    knowledgeCutoff: '2025-06-01',
    // Alibaba itself recommends the general-purpose models over Qwen-Coder, so
    // this sits in "Older models" — but it is NOT superseded: it is a distinct
    // coding specialist and Alibaba's cheap tier (US $0.30/$1 vs qwen3.8-max's
    // $2/$6), with no newer coder id. Superseding it would leave Alibaba with
    // only the flagship.
    deprecatedAt: '2026-07-28',
  },

  // ---------------------------------------------------------------------------
  // Zhipu (GLM)
  // Verified: https://docs.z.ai/guides/overview/pricing
  //           https://docs.z.ai/guides/llm/glm-5.4
  //           https://docs.z.ai/api-reference/llm/chat-completion
  // glm-5.4 (2026-11-23) is the flagship — same rate card ($1.40/$4.40, cached
  // $0.26) and reasoning_effort surface (low|high|max, thinking always enabled)
  // as glm-5.3, adding native multimodal input (image/video/file).
  // glm-5.2 took reasoning_effort minimal|none|low|medium|high|xhigh|max
  // (low/medium coerce to high, xhigh to max; minimal/none skip thinking).
  // glm-5.3 narrowed that to low|high|max only, default max, and disabling
  // reasoning is no longer supported — so no minimal/none tier on 5.3+.
  // glm-5 has thinking on/off only and was REPRICED (was $0.72/$2.30).
  // ---------------------------------------------------------------------------
  {
    id: 'glm-5.4',
    provider: 'zhipu',
    label: 'GLM-5.4',
    description: 'Native multimodal frontier agentic — 1M context',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Z.ai's own default is max; high is the balanced tier we default to,
    // matching glm-5.3. Thinking can NOT be turned off (`thinking.type` only
    // supports `enabled`).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // NO webSearchToolType: Zhipu's web_search never runs alongside function
    // tools or on a stream (see @molecule/api-ai-zhipu), so it cannot serve
    // Synthase — sending it only told the model it had a tool that never ran.
    inputPricePerMTok: 1.4,
    outputPricePerMTok: 4.4,
    // GLM context cache: read ≈0.19× input, no write premium (storage free).
    cacheReadPricePerMTok: 0.26,
    cacheWritePricePerMTok: 1.4,
    // EU default since 2026-12-18 via Mistral EU (api.eu.mistral.ai, model
    // zai-glm-5-4; live-verified 2026-12-18: 1M ctx, vision, low|high|max
    // reasoning_effort, temperature=0, forced tool_choice, and prompt_cache_key
    // hits). Billed at 1.1× Mistral list ($1.40/$4.40, cached $0.18 →
    // $1.54/$4.84, cached $0.198, verified on docs.mistral.ai/models/zai-glm-5-4).
    // DeepInfra does not serve GLM-5.4 yet; native z.ai stays selectable as 'cn'.
    regions: ['eu', 'cn'],
    regionPricing: {
      eu: {
        inputPricePerMTok: 1.54,
        outputPricePerMTok: 4.84,
        cacheReadPricePerMTok: 0.198,
        cacheWritePricePerMTok: 1.54,
      },
    },
    // Not published by Z.ai — best-effort estimate for the 5.4 generation.
    knowledgeCutoff: '2025-06-01',
  },
  {
    id: 'glm-5.3',
    provider: 'zhipu',
    label: 'GLM-5.3',
    description: 'Open-source SOTA agentic — 1M context',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Z.ai's own default is max (deep reasoning); high is the balanced tier we
    // default to, same call as glm-5.2. Thinking can NOT be turned off here.
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // The chat-completion reference gates web_search per model only in its
    // VISION section; for text models the tool is listed unconditionally, as it
    // was when glm-5.2 was cataloged.
    // NO webSearchToolType: Zhipu's web_search never runs alongside function
    // tools or on a stream (see @molecule/api-ai-zhipu), so it cannot serve
    // Synthase — sending it only told the model it had a tool that never ran.
    inputPricePerMTok: 1.4,
    outputPricePerMTok: 4.4,
    // GLM context cache: read ≈0.19× input, no write premium.
    cacheReadPricePerMTok: 0.26,
    cacheWritePricePerMTok: 1.4,
    // Pinned to the native host, billing the list card above. DeepInfra has
    // since STARTED serving zai-org/GLM-5.3 (it 404'd when this was cataloged
    // on 2026-08-26; live 2026-09-02 at $1.20/$4.00, cache read 0.1× = $0.12,
    // i.e. below native). Adding 'us' here is not a catalog-only edit — it
    // needs a matching entry in molecule-dev's region-model-maps.ts and a
    // regionPricing block, moved together, or dispatch sends the canonical id
    // and 404s. Left as a human decision.
    regions: ['cn'],
    // Same base weights as glm-5.2, so the same best-effort estimate — Z.ai
    // publishes no cutoff.
    knowledgeCutoff: '2025-06-01',
    // Superseded by glm-5.4 (same flagship tier and rate card, adding native
    // multimodal input) — kept priceable.
    deprecatedAt: '2026-12-02',
    supersededBy: 'glm-5.4',
  },
  {
    // The high-speed serving tier of the GLM-5.3-Flash series (~200 tokens/s
    // per the GLM-5.3-Flash guide) — same series surface, higher rate card.
    // Same 5.3 generation as glm-5.3-flash, so neither supersedes the other.
    id: 'glm-5.3-flashx',
    provider: 'zhipu',
    label: 'GLM-5.3 FlashX',
    description: 'High-speed native multimodal coding + agents — 1M context',
    contextWindow: 1_048_576,
    // "GLM-5.3-Flash series supports a maximum output length of 128K" —
    // chat-completion API reference, checked 2026-09-23.
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    // Same surface as glm-5.3-flash: low|high|max only, default max, thinking
    // cannot be disabled. high is the balanced tier we default to.
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Series input: text, images, video, files (glm-5.3-flashx appears in the
    // chat-completion reference's image examples).
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // NO webSearchToolType: Zhipu's web_search never runs alongside function
    // tools or on a stream (see @molecule/api-ai-zhipu), so it cannot serve
    // Synthase — sending it only told the model it had a tool that never ran.
    // List card, verified 2026-09-23 on the Z.ai pricing page.
    inputPricePerMTok: 0.37,
    outputPricePerMTok: 1.25,
    // GLM context cache: read ≈0.2× input, no write premium (storage free).
    cacheReadPricePerMTok: 0.075,
    cacheWritePricePerMTok: 0.37,
    // Native host only: api.deepinfra.com/models/zai-org/GLM-5.3-FlashX is a
    // 404 (checked 2026-09-23), so there is no US re-host to map.
    regions: ['cn'],
    // Not published by Z.ai — best-effort estimate for the 5.3 generation.
    knowledgeCutoff: '2025-06-01',
  },
  {
    id: 'glm-5.3-flash',
    provider: 'zhipu',
    label: 'GLM-5.3 Flash',
    description: 'Native multimodal, efficient coding + agents — 1M context',
    contextWindow: 1_048_576,
    // "GLM-5.3-Flash ... support[s] a maximum output length of 128K" —
    // chat-completion API reference, checked 2026-08-27.
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    // Same narrowed surface as glm-5.3: low|high|max only, thinking cannot be
    // disabled. Z.ai recommends max; high is the balanced tier we default to,
    // same call as glm-5.3.
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Native multimodal input: text, images, video, files.
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // NO webSearchToolType: Zhipu's web_search never runs alongside function
    // tools or on a stream (see @molecule/api-ai-zhipu), so it cannot serve
    // Synthase — sending it only told the model it had a tool that never ran.
    // List card, re-verified 2026-09-10 on the Z.ai pricing page after the
    // 50%-off launch promo ($0.075/$0.25, cached $0.015) ended on schedule
    // 2026-09-09 24:00 UTC+8 — this IS what the provider bills now; models.dev
    // still carries the expired promo rate (KNOWN_DIVERGENCES entry in
    // check-model-freshness, re-verify date 2026-12-09).
    inputPricePerMTok: 0.15,
    outputPricePerMTok: 0.5,
    // GLM context cache: read 0.2× input, no write premium.
    cacheReadPricePerMTok: 0.03,
    cacheWritePricePerMTok: 0.15,
    // US default since 2026-12-17 (owner policy: every model offering a US
    // zero-data-retention host defaults to 'us'). Live-verified 2026-12-17 on
    // DeepInfra's zai-org/GLM-5.3-Flash: 200 OK, identical rate card
    // ($0.15/$0.50, cache read 0.2× = $0.03), and prompt caching hits and bills
    // cached tokens cleanly. EU added 2026-12-18 via Mistral EU
    // (api.eu.mistral.ai, zai-glm-5-3-flash; live-verified 2026-12-18: 1M ctx,
    // vision, low|high|max reasoning_effort, temperature=0, forced tool_choice,
    // and prompt_cache_key hits; 1.1× Mistral list $0.15/$0.50/$0.03 →
    // $0.165/$0.55/$0.033, verified on docs.mistral.ai/models/zai-glm-5-3-flash).
    // Native z.ai stays selectable as 'cn'.
    regions: ['us', 'eu', 'cn'],
    regionPricing: {
      us: { inputPricePerMTok: 0.15, outputPricePerMTok: 0.5, cacheReadPricePerMTok: 0.03 },
      eu: {
        inputPricePerMTok: 0.165,
        outputPricePerMTok: 0.55,
        cacheReadPricePerMTok: 0.033,
        cacheWritePricePerMTok: 0.165,
      },
    },
    // Not published by Z.ai — best-effort estimate for the 5.3 generation.
    knowledgeCutoff: '2025-06-01',
  },
  {
    id: 'glm-5.2',
    provider: 'zhipu',
    label: 'GLM-5.2',
    description: 'Open-source SOTA agentic — 1M context',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['minimal', 'high', 'max'],
    defaultEffortLevel: 'high',
    // Z.ai's default is max (= L, positioned for long-horizon coding); M =
    // high is the balanced tier; minimal (= S) skips thinking for fast turns.
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // NO webSearchToolType: Zhipu's web_search never runs alongside function
    // tools or on a stream (see @molecule/api-ai-zhipu), so it cannot serve
    // Synthase — sending it only told the model it had a tool that never ran.
    inputPricePerMTok: 1.4,
    outputPricePerMTok: 4.4,
    // GLM context cache: read ≈0.19× input, no write premium.
    cacheReadPricePerMTok: 0.26,
    cacheWritePricePerMTok: 1.4,
    // US default (DeepInfra bills ~half native). Verified 2026-08-01.
    regions: ['us', 'cn'],
    // NB: DeepInfra returns NO cached-token usage (verified live 2026-08-28:
    // an identical ~2.6k-token prefix twice reported full input both passes,
    // no prompt_tokens_details) — the us cacheRead rate below is informational
    // only; metering always bills full input there. Native z.ai reports and
    // discounts cached tokens correctly.
    // US = DeepInfra, verified 2026-12-24 on api.deepinfra.com/models/
    // zai-org/GLM-5.2 (the list endpoint carries the same block):
    // cents_per_input_token 0.00005625 ($0.5625/MTok), cents_per_output_token
    // 0.00018 ($1.80/MTok), rate_per_input_token_cached 0.18666667 × input =
    // $0.105/MTok, `discount: null`, not deprecated, no `replaced_by`. Was
    // $0.75/$2.40/$0.14: DeepInfra cut the card 25%. The card also lists
    // explicit cache-write multipliers (1.25× for 5m, 2× for 1h); the zhipu
    // bond sends no explicit cache control, so none applies and this row keeps
    // omitting cacheWritePricePerMTok (→ the region input rate).
    regionPricing: {
      us: { inputPricePerMTok: 0.5625, outputPricePerMTok: 1.8, cacheReadPricePerMTok: 0.105 },
    },
    // Not published by Z.ai — best-effort estimate.
    knowledgeCutoff: '2025-06-01',
    // Superseded by glm-5.4 (same tier and rate card) — kept priceable. Points
    // past glm-5.3, which is itself superseded: supersededBy must name a
    // SELECTABLE model so a saved selection resolves in one hop.
    deprecatedAt: '2026-08-26',
    supersededBy: 'glm-5.4',
  },
  {
    id: 'glm-5',
    provider: 'zhipu',
    label: 'GLM-5',
    description: '77.8% SWE-bench — open-source agentic, 200K context',
    contextWindow: 202_752,
    maxOutputTokens: 131_072,
    supportsThinking: true,
    thinkingBudgetTokens: 8_000,
    // Thinking on/off only (reasoning_effort is glm-5.2-only) — no depth
    // control; defaults to enabled upstream.
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: true,
    supportsTools: true,
    // NO webSearchToolType: Zhipu's web_search never runs alongside function
    // tools or on a stream (see @molecule/api-ai-zhipu), so it cannot serve
    // Synthase — sending it only told the model it had a tool that never ran.
    // Repriced by Z.ai around the GLM-5.1 launch (was $0.72/$2.30).
    inputPricePerMTok: 1,
    outputPricePerMTok: 3.2,
    // GLM context cache: read 0.2× input, no write premium.
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 1,
    // US default (DeepInfra bills below native). Verified 2026-08-01.
    regions: ['us', 'cn'],
    // NB: DeepInfra returns NO cached-token usage (verified live 2026-08-28:
    // an identical ~2.6k-token prefix twice reported full input both passes,
    // no prompt_tokens_details) — the us cacheRead rate below is informational
    // only; metering always bills full input there. Native z.ai reports and
    // discounts cached tokens correctly.
    regionPricing: {
      us: { inputPricePerMTok: 0.6, outputPricePerMTok: 2.08, cacheReadPricePerMTok: 0.12 },
    },
    knowledgeCutoff: '2025-01-01',
    // Superseded by glm-5.4 (same line, bigger window, reasoning_effort) — kept
    // priceable. Points past glm-5.2/glm-5.3, which are themselves superseded:
    // supersededBy must name a SELECTABLE model so a saved selection resolves
    // in one hop.
    deprecatedAt: '2026-07-28',
    supersededBy: 'glm-5.4',
  },

  // ---------------------------------------------------------------------------
  // Mistral (api.eu.mistral.ai — EU regional inference)
  // Verified 2026-12-17: https://docs.mistral.ai/inference/pricing/
  //                      https://docs.mistral.ai/inference/regional-inference
  //                      https://docs.mistral.ai/inference/conversations/reasoning
  // Base rates carry Mistral's global list prices (what models.dev verifies);
  // `regionPricing.eu` carries the documented 1.1× (+10%) EU regional rates.
  // ---------------------------------------------------------------------------
  {
    id: 'mistral-large-4',
    provider: 'mistral',
    label: 'Mistral Large 4',
    description: 'Mistral flagship — 1T MoE, 1M context, multimodal, EU-hosted',
    contextWindow: 1_048_576,
    maxOutputTokens: 262_144,
    // Always reasons — live 2026-12-17 on api.eu.mistral.ai: reasoning_effort
    // accepts low|medium|high (default high) and rejects none/max with 400.
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Global list rates ($0.70/$2.10, cached $0.07, no write premium).
    inputPricePerMTok: 0.7,
    outputPricePerMTok: 2.1,
    cacheReadPricePerMTok: 0.07,
    cacheWritePricePerMTok: 0.7,
    // Pinned to EU (api.eu.mistral.ai): live 2026-12-17 api.us.mistral.ai 400s
    // invalid_model; EU regional inference bills 1.1× standard list rates.
    regions: ['eu'],
    regionPricing: {
      eu: {
        inputPricePerMTok: 0.77,
        outputPricePerMTok: 2.31,
        cacheReadPricePerMTok: 0.077,
        cacheWritePricePerMTok: 0.77,
      },
    },
    // Not published by Mistral — best-effort estimate for the Oct 2026 release.
    knowledgeCutoff: '2026-06-01',
  },
  {
    id: 'mistral-5-flash',
    provider: 'mistral',
    label: 'Mistral 5 Flash',
    description: 'Fast agentic & coding MoE — 422B (24B active), 1M context, EU-hosted',
    contextWindow: 1_048_576,
    maxOutputTokens: 262_144,
    // Always reasons — live 2026-12-17 on api.eu.mistral.ai: reasoning_effort
    // accepts low|high|max (default high) and rejects none/medium with 400.
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Live 2026-12-17 on api.eu.mistral.ai: temperature=0 returns 400
    // "temperature is controlled by reasoning_effort for this model; omit it or use 1.0."
    rejectsTemperature: true,
    // Global list rates ($0.21/$0.60, cached $0.025, no write premium).
    inputPricePerMTok: 0.21,
    outputPricePerMTok: 0.6,
    cacheReadPricePerMTok: 0.025,
    cacheWritePricePerMTok: 0.21,
    // Pinned to EU (api.eu.mistral.ai): live 2026-12-17 api.us.mistral.ai 400s
    // invalid_model; EU regional inference bills 1.1× standard list rates.
    regions: ['eu'],
    regionPricing: {
      eu: {
        inputPricePerMTok: 0.231,
        outputPricePerMTok: 0.66,
        cacheReadPricePerMTok: 0.0275,
        cacheWritePricePerMTok: 0.231,
      },
    },
    // Not published by Mistral — best-effort estimate for the Dec 2026 release.
    knowledgeCutoff: '2026-08-01',
  },
  {
    id: 'mistral-5-nano',
    provider: 'mistral',
    label: 'Mistral 5 Nano',
    description: 'Ultra-cheap high-volume MoE — 95B (6.7B active), 1M context, EU-hosted',
    contextWindow: 1_048_576,
    maxOutputTokens: 262_144,
    // Always reasons — live 2026-12-17 on api.eu.mistral.ai: reasoning_effort
    // accepts low|high|max (default high) and rejects none/medium with 400.
    supportsThinking: true,
    thinkingBudgetTokens: 16_000,
    thinkingConfigurable: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    defaultEffortLevel: 'high',
    supportsVision: true,
    supportsPromptCaching: true,
    supportsTools: true,
    // Live 2026-12-17 on api.eu.mistral.ai: temperature=0 returns 400
    // "temperature is controlled by reasoning_effort for this model; omit it or use 1.0."
    rejectsTemperature: true,
    // Global list rates ($0.105/$0.30, cached $0.0125, no write premium).
    inputPricePerMTok: 0.105,
    outputPricePerMTok: 0.3,
    cacheReadPricePerMTok: 0.0125,
    cacheWritePricePerMTok: 0.105,
    // Pinned to EU (api.eu.mistral.ai): live 2026-12-17 api.us.mistral.ai 400s
    // invalid_model; EU regional inference bills 1.1× standard list rates.
    regions: ['eu'],
    regionPricing: {
      eu: {
        inputPricePerMTok: 0.1155,
        outputPricePerMTok: 0.33,
        cacheReadPricePerMTok: 0.01375,
        cacheWritePricePerMTok: 0.1155,
      },
    },
    // Not published by Mistral — best-effort estimate for the Dec 2026 release.
    knowledgeCutoff: '2026-08-01',
  },
] as const

# @molecule/api-resource-ai-models

## 1.34.1

### Patch Changes

- Disables retired kimi-k2.7-code (superseded by kimi-k3.2-flash) and limits kimi-k2.6 to the US region after Moonshot retired its K2 models natively.

## 1.34.0

### Minor Changes

- Adds kimi-k3.2-flash ($0.30/$1.20); Kimi K3.1 Pro and K3.1 Pro Highspeed no longer advertise web search, which Moonshot's endpoint is not answering reliably.

## 1.33.3

### Patch Changes

- Documents that mindlab/macaron-v1.1-venti-ultra is not in the catalog because Alibaba Model Studio serves it only in its Singapore (International) deployment scope.
- Documents that mindlab/macaron-v1.1-venti-max is not in the catalog because Alibaba Model Studio serves it only in its Singapore (International) deployment scope.

## 1.33.2

### Patch Changes

- Lowers the US (DeepInfra) prices of DeepSeek V4.1 Flash ($0.098/$0.294), DeepSeek V4 Flash Vision Exp ($0.2156/$0.6468) and GLM-5.2 ($0.5625/$1.80), which leaves Qwen4 35B-A3B as the only other model cheaper than the free-tier default.

## 1.33.1

### Patch Changes

- Corrects the output price of gemini-3.5-flash to $7.50 per MTok: Google serves that model as Gemini 3.6 Flash and bills its rates.

## 1.33.0

### Minor Changes

- Adds claude-sonnet-5-6 ($2/$10); supersedes claude-sonnet-5-5.
- Adds claude-opus-5-6 ($4/$20); supersedes claude-opus-5-5.

## 1.32.0

### Minor Changes

- Adds gemini-helium ($1.50/$7.50); Gemini 4 Hydrogen and Gemini 3.5 to 3.8 Flash now resolve to it.

## 1.31.0

### Minor Changes

- Allow free-tier users to select models strictly cheaper than the free-tier default model (raises the `@molecule/app-ai-models` peer floor to `^1.6.0`).

## 1.30.0

### Minor Changes

- Adds EU regional inference support for `glm-5.4` (EU default) and `glm-5.3-flash` via Mistral EU regional pricing.

## 1.29.0

### Minor Changes

- Adds Mistral EU model support (`mistral-large-4`, `mistral-5-flash`, `mistral-5-nano`), EU region flag handling, and Mistral bond improvements (multi-turn thinking replay, prompt caching keys, reasoning token reporting, HTTP 402 balance errors, `modelMap`, and `mistral-large-4` default).

## 1.28.1

### Patch Changes

- Default deepseek-flash, deepseek-v4-pro, qwen4-35b-a3b, and glm-5.3-flash to the US processing region while keeping China selectable.

## 1.28.0

### Minor Changes

- Adds claude-fable-5-2, gemini-4-carbon, and qwen4-35b-a3b; supersedes claude-fable-5-1 and gemini-4-argon.

## 1.27.1

### Patch Changes

- Documents that MiniMax-M4-Highspeed is left out of the catalog until the MiniMax API serves it.
- Notes that the DeepInfra US region for deepseek-flash now serves the DeepSeek-V4.1-Flash-1214 snapshot (pricing unchanged).

## 1.27.0

### Minor Changes

- Adds GPT-6.3 Astra Healthcare (`gpt-6.3-astra-healthcare`, $8/$40 per MTok, 1M context, vision, web search, caching).

## 1.26.0

### Minor Changes

- Adds GPT-6.3 Astra (`gpt-6.3-astra`, $8/$40 per MTok, 1M context, vision, web search, caching); supersedes GPT-6.2 Astra.

## 1.25.2

### Patch Changes

- Reprices the native Alibaba cards to the rates Alibaba bills them at (qwen4-max $1.413/$4.24, qwen3.8-max $1.65/$4.951, qwen3.8-flash $0.113/$0.382 per million tokens; cache writes $1.767 and $2.063 on the first two) and disables MiniMax M2.5 and M2.7, which MiniMax has retired.
- Reprices the cache lines of the native Alibaba cards to the rates Alibaba publishes for them: qwen4-max cache reads $0.071, qwen3.8-max $0.206, qwen3.8-flash $0.014 with cache writes $0.177, and qwen3.7-max cache writes $3.125 per million tokens.

## 1.25.1

### Patch Changes

- Grok 4.7, MiniMax M4 and M3.1 Flash, and the Kimi K3.1 Pro pair can now search the web during a chat turn.

## 1.25.0

### Minor Changes

- Adds MiniMax M4 ($0.80/$3.10, 1M context, always-on thinking with tunable effort levels) and marks MiniMax M3 as superseded by it.

### Patch Changes

- Set defaultEffortLevel to high for deepseek-flash.
- Marks Google's Gemini 4 Argon as deprecated (December 1, 2026); it stays selectable at $4/$20, and Google routes its requests to Gemini 4 Carbon from December 15.

## 1.24.0

### Minor Changes

- Add Zhipu GLM-5.4 to the model catalog and mark GLM-5.3 as superseded by it.

## 1.23.2

### Patch Changes

- Notes that Gemini 4 Argon's launch promo ended on November 30, 2026, so the catalog's $4/$20 rates (cached input $0.20) are now the provider's list rates; no price changes.
- Corrects the knowledge cutoff of GPT-5.6 Sol, GPT-5.6 Terra and GPT-5.6 Luna to February 16, 2026, the date OpenAI publishes; no price changes.
- Notes that OpenAI's GPT-5.6 Sol promotional pricing ended on November 30, 2026, so the catalog's $5/$30 rates (cached input $0.50) are the provider's list rates again; no price changes.

## 1.23.1

### Patch Changes

- Documents qwen4-max's cache-write price as the provider's implicit-cache rate ($1.5/MTok, unchanged); models.dev lists the explicit-cache rate.

## 1.23.0

### Minor Changes

- Adds deepseek-v4-flash-vision-exp (US re-host $0.44/$1.32, cached $0.014) — the experimental vision-tuned V4 Flash, served on DeepInfra.
- Adds Google's Gemini 4 Neon model ($3/$15 per MTok) to the catalog.

## 1.22.1

### Patch Changes

- Disables grok-build-0.1 — xAI removed it from its API, so it can no longer serve requests.

## 1.22.0

### Minor Changes

- Adds OpenAI's GPT-6.2 generation: GPT-6.2 Astra (gpt-6.2-astra), the flagship at $8/$40 per MTok, and GPT-6.2 Sol (gpt-6.2-sol), the coding & agentic tier at $2/$10 — both 1M context with vision, web search and caching. They supersede GPT-6 Astra and GPT-6.1 Sol respectively, which stay priceable for past usage.

## 1.21.0

### Minor Changes

- Adds Qwen4 Max (qwen4-max), Alibaba's next flagship — 1M context, multimodal input, hybrid thinking at $1.50/$4.50 per MTok (US region $1.413/$4.24). It supersedes Qwen3.8 Max, which stays priceable for past usage.

## 1.20.2

### Patch Changes

- DeepSeek peak-pricing exclusions now cover the 2027 Chinese public holidays, so those dates bill at the off-peak rate.

## 1.20.1

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.20.0

### Minor Changes

- Adds gemini-4-hydrogen ($1.50/$7.50, thinking low–xhigh) as the Google flash-tier model; Gemini 3.5–3.8 Flash now resolve to it.

## 1.19.3

### Patch Changes

- Notes that the DeepInfra US region for deepseek-flash now serves the DeepSeek-V4.1-Flash-1017 snapshot (pricing unchanged).

## 1.19.2

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.19.1

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.19.0

### Minor Changes

- Adds gpt-6.1-terra ($1/$5) and supersedes gpt-5.6-terra with it.

## 1.18.2

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.18.0

### Minor Changes

- Adds kimi-k3.1-pro, Moonshot's flagship ($2/$10, 1M context); older Kimi generations supersede to it.
- Adds kimi-k3.1-pro-highspeed, Moonshot's K3.1 Pro speed tier ($4/$20, 1M context); kimi-k3 is superseded by it.

## 1.17.4

### Patch Changes

- 7dad990: Default DeepSeek Flash to low reasoning effort while preserving explicit effort selections.

## 1.17.3

### Patch Changes

- 32a31b1: DeepSeek V4.1 Flash now exposes opt-in reasoning effort (`off` by default, with `low`/`high`/`max`), and stays non-thinking unless a level is chosen.

## 1.17.2

### Patch Changes

- 73602e1: Re-verifies the DeepSeek rate card and peak-hours rule against the provider's pricing page; prices unchanged.

## 1.17.1

### Patch Changes

- 26edb79: Re-verifies the GLM-5.x rate cards against Z.ai's pricing page; no prices changed.

## 1.17.0

### Minor Changes

- 06d7140: Adds MiniMax M3.1 Flash ($0.15/$0.60, 1M context, always-on thinking with tunable effort levels).

## 1.16.1

### Patch Changes

- ae95889: Documents the re-verified DeepSeek V4.1 Flash US re-host rate card (unchanged: $0.20/$0.60 per MTok, cached input $0.006).

## 1.16.0

### Minor Changes

- 058f49c: Adds Gemini 4 Argon, Google's flagship reasoning model ($4/$20 per MTok, cached input $0.20).

### Patch Changes

- 34bffaa: GLM-5.3 Flash now defaults to the z.ai region; the US region stays selectable at the same price.

## 1.15.2

### Patch Changes

- a901a03: Kimi K2.7 Code now serves from Moonshot's native endpoint only — the US re-host retired the model.

## 1.15.1

### Patch Changes

- adf0162: A model whose `regions` list is empty now resolves to the platform default region instead of no region at all.
- 757fc8d: Qwen3 Coder Plus now runs on its US re-host only, at unchanged rates ($0.30/$1, cached reads $0.10) — DashScope retired the model.

## 1.15.0

### Minor Changes

- 3226580: `scheduledPricing` can carry a replacement `longContextPricing` band that takes effect from the same `effectiveFrom` (omitted → the existing band carries through), so a price change on a prompt-length-priced model moves both rate cards together. `effectiveLongContextPricing()` resolves the band in effect at an instant; `modelRegionRates()` and `withEffectivePricing()` use it.

## 1.14.0

### Minor Changes

- 2fe171d: Adds `longContextPricing` to model definitions and an optional `promptTokens` argument to `modelRegionRates`, so models priced by prompt length (Claude Haiku 5.5 above 100K tokens) bill the long-context rates.
- cd92621: Adds claude-haiku-5-5 ($0.10/$0.50 per MTok, 1M context) and supersedes Claude Haiku 4.5 with it.

### Patch Changes

- 301690d: Corrects the Claude Sonnet 5.5 cache-read price to $0.10/MTok.

## 1.13.0

### Minor Changes

- Add claude-opus-5-5 (released 2026-09-22; provider-verified). Supersession re-pointed one hop: opus-5/4-8/4-7/4-6 → opus-5-5.

## 1.12.0

### Minor Changes

- 8963d38: Adds grok-4.7 ($2/$6, cached $0.50) and marks grok-4.5 as superseded by it.
- f72ed43: Adds grok-4.6 ($2/$6, cached $0.50), marked superseded by grok-4.7.

## 1.11.0

### Minor Changes

- 5b95c8c: Adds gpt-6.1-sol ($2/$10, cached input $0.10), which supersedes gpt-6-sol.

## 1.10.0

### Minor Changes

- b18384d: Adds claude-sonnet-5-5 ($2/$10) and marks claude-sonnet-5 as superseded by it.

## 1.9.1

### Patch Changes

- 43012ca: Mark the OpenAI gpt-5.5, gpt-5.6 and gpt-6 sol/luna entries `rejectsTemperature`, and document `toolsRequireReasoningOff` as applying to tool-less calls only.

## 1.9.0

### Minor Changes

- 1412226: Add `webSearchPricePer1k` to price web searches; enable web search on OpenAI models and remove it from Zhipu GLM models, where it never runs alongside function tools.

## 1.8.0

### Minor Changes

- b703490: Add `gpt-6-astra`.

## 1.7.0

### Minor Changes

- 79524c5: Adds `gpt-6-sol` ($2/$10) and `gpt-6-luna` ($0.10/$0.50). The GPT-5.6 models are superseded by them and stay priced but are no longer selectable.
- 9bb996f: Adds `rejectsForcedToolChoice` and `rejectsTemperature` to model definitions and sets them on the Claude, Kimi and other models whose providers reject a forced tool choice or a caller-chosen temperature. `deepseek-v4-pro` is offered again.
- 552bc23: Peak pricing can exclude dates (`peakPricing.excludedDatesUtc`), and the DeepSeek models exclude Chinese public holidays, which DeepSeek bills off-peak. `peakPricing.rule` records the provider's own peak-hours sentence and where it is published.
- 969d4e8: Adds glm-5.3-flashx ($0.37/$1.25).

### Patch Changes

- a659817: Keeps deepseek-v4-pro at its V4-Pro rates ($0.66/$1.98, cache read $0.022) after DeepSeek withdrew the planned 2026-09-14 switch to V4.1 Flash pricing.

## 1.6.3

### Patch Changes

- 04d3f3b: Docs: records why `gpt-6-astra` is not in the catalog.

## 1.6.1

### Patch Changes

- Offers a `us` region for `deepseek-flash` (DeepSeek V4.1 Flash on the DeepInfra re-host, with its rate card) beside the native default.

## 1.6.0

### Minor Changes

- Adds DeepSeek V4.1 Flash (`deepseek-flash` — multimodal, cn-native, 1M context) as the go-forward flash id and free-tier default; deprecates `deepseek-v4-pro` (routes to V4.1 Flash at Flash prices from 2026-09-14 upstream) and the retired `deepseek-v4-flash` id, whose native card now carries the V4.1 rates; removes gpt-5.6-luna's free-tier region carve-out.

## 1.5.1

### Patch Changes

- 22c43d9: Update deepseek-v4-flash US-region pricing to $0.06 / $0.18 per million tokens (cache read $0.015).

## 1.5.0

### Minor Changes

- Add gemini-3.8-flash and deprecate gemini-3.7-flash; record the DeepInfra US region for glm-5.3.

## 1.4.0

### Minor Changes

- d65d436: Adds `claude-fable-5-1` (Anthropic's current latest; same $10/$50 per MTok as `claude-fable-5`, with $0.25/MTok cache reads) and marks `claude-fable-5` as legacy. `claude-sonnet-5` is now listed at its standard $2/$10 rate. Model ids with a dash-separated minor version (e.g. `claude-fable-5-1`) now parse as a newer generation of their family instead of a sibling.
- 1491a42: Peak-hour pricing windows can be restricted to certain UTC weekdays (`peakPricing.windows[].daysOfWeekUtc`), and the DeepSeek entries now carry the Monday-through-Friday qualifier their rate card publishes, so weekend hours inside those windows no longer meter at the peak multiplier. The `/models` picker labels a weekday-only window with the days it applies on.

## 1.3.0

### Minor Changes

- 77b62e0: Add qwen3.8-flash (Alibaba's low-cost tier: 1M context, 131K output, multimodal input, hybrid thinking; native host); correct qwen3.8-max's implicit cache-read price.

## 1.2.7

### Patch Changes

- b8d9929: Correct the Anthropic `codeExecutionToolType` to the current `code_execution_20260521` (the previous value was a beta-header date, not a tool type) and remove `webSearchToolType` from OpenAI entries — the chat-completions endpoint the OpenAI provider uses has no such tool type, so advertising it surfaced a capability that could never work.

## 1.2.6

### Patch Changes

- c113381: Add GLM-5.3 Flash (zhipu): native multimodal, 1M context, 128K output, low/high/max reasoning, served in us + cn regions.

## 1.2.5

### Patch Changes

- Make gpt-5.6-luna the free-tier planner and drop minimax-m3's stale free-tier region carve-out.

## 1.2.4

### Patch Changes

- eebd6ac: Mark `gpt-5.6-luna` free-tier plan-eligible in the `us` region (`freeTierRegions: ['us']`), so it can serve as a free-tier plan-mode default and free users may select it in plan mode.

## 1.2.3

### Patch Changes

- DeepSeek pro and flash now carry their August 2026 rates, with peak pricing live in place of the staged schedule.

## 1.2.2

### Patch Changes

- 97b3423: Record the 2026-08-15 re-verification of the Qwen3.8 Max US re-host rates, and why DeepInfra's open-weight `Qwen3.8-2.4T-A95B` is deliberately not carried alongside it.

## 1.2.1

### Patch Changes

- 5105f6b: Catalog refresh: corrected US re-host rates (minimax-m3, qwen max models), deepseek-v4-flash defaults to its US re-host, peak surcharges only bill on the native provider, and notes for DeepInfra's -0813 snapshot pricing.

## 1.2.0

### Minor Changes

- 8dcc4f3: Model definitions can stage an announced price change with `scheduledPricing`: a dated rate card that replaces the base rates from its `effectiveFrom` instant. Pricing resolves per request, so the catalog is correct on both sides of a switch without an edit landed at the moment it takes effect. `GET /ai/models` serves whichever rates are billing now. DeepSeek V4 Pro and Flash carry the provider's 2026-08-16 rise, including its peak-hour windows. New exports: `effectiveBaseRates`, `effectivePeakPricing`, `withEffectivePricing`; `modelRegionRates` takes an optional instant.

## 1.1.0

### Minor Changes

- cda70ae: Model definitions accept `supersededBy`, naming the newer-generation model that replaces an older one. Superseded models are excluded from `MODEL_IDS`, `getAvailableModels()`, `GET /ai/models` and the client picker helpers — so only the newest generation of a family is offered — while `getModel()` still returns them so saved selections and past usage stay priceable. New helpers: `isSelectableModel()` and `resolveSelectableModelId()` (server), `isSelectableModel()` (client). The Alibaba AI bond now defaults to `qwen3.8-max`.

### Patch Changes

- a8b91df: Kimi K3 is now available in the US processing region and defaults to it, priced at $2.85/$14.25 per MTok with cache reads at $0.285 — cheaper than the native host on every axis, with the full 1M context. Kimi K2.7 Code's US rates were re-verified and corrected to $0.68/$3.40 (cache reads $0.136). Every multi-region model's default region is now the cheapest one for real agentic traffic, enforced by a test.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-resource@1.0.1

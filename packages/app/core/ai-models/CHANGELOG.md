# @molecule/app-ai-models

## 1.6.0

### Minor Changes

- Allow free-tier users to select models strictly cheaper than the free-tier default model (raises the `@molecule/app-ai-models` peer floor to `^1.6.0`).

## 1.5.0

### Minor Changes

- Adds Mistral EU model support (`mistral-large-4`, `mistral-5-flash`, `mistral-5-nano`), EU region flag handling, and Mistral bond improvements (multi-turn thinking replay, prompt caching keys, reasoning token reporting, HTTP 402 balance errors, `modelMap`, and `mistral-large-4` default).

## 1.4.5

### Patch Changes

- Guard non-finite numbers and invalid dates in core and native formatting utilities

## 1.4.4

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.4.2

### Patch Changes

- 7dad990: Default DeepSeek Flash to low reasoning effort while preserving explicit effort selections.

## 1.4.1

### Patch Changes

- 32a31b1: DeepSeek V4.1 Flash now exposes opt-in reasoning effort (`off` by default, with `low`/`high`/`max`), and stays non-thinking unless a level is chosen.

## 1.4.0

### Minor Changes

- 552bc23: Peak pricing can exclude dates (`peakPricing.excludedDatesUtc`), and the DeepSeek models exclude Chinese public holidays, which DeepSeek bills off-peak. `peakPricing.rule` records the provider's own peak-hours sentence and where it is published.

## 1.3.0

### Minor Changes

- 1491a42: Peak-hour pricing windows can be restricted to certain UTC weekdays (`peakPricing.windows[].daysOfWeekUtc`), and the DeepSeek entries now carry the Monday-through-Friday qualifier their rate card publishes, so weekend hours inside those windows no longer meter at the peak multiplier. The `/models` picker labels a weekday-only window with the days it applies on.

## 1.2.0

### Minor Changes

- The model picker prices models on cache reads — the dominant cost in agentic traffic — instead of list input price alone, and flags models whose region is in a peak-surcharge window.

## 1.1.0

### Minor Changes

- cda70ae: Model definitions accept `supersededBy`, naming the newer-generation model that replaces an older one. Superseded models are excluded from `MODEL_IDS`, `getAvailableModels()`, `GET /ai/models` and the client picker helpers — so only the newest generation of a family is offered — while `getModel()` still returns them so saved selections and past usage stay priceable. New helpers: `isSelectableModel()` and `resolveSelectableModelId()` (server), `isSelectableModel()` (client). The Alibaba AI bond now defaults to `qwen3.8-max`.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-http@1.0.1

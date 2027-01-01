# AGENTS.md: molecule.dev

> **Parallel-agent machine:** Claude Code, Codex, and Antigravity hooks auto-register sessions in the shared presence registry (`docs/agent-presence.md` in the aggregate workspace). If no hook supplied `MOL_AGENT_ID`, register manually via `node "$(node scripts/lib/aggregate-root.mjs)/scripts/agent-presence.mjs" register --repo molecule --work "<what>"`. Before shared installs or kills, check `list`, take `claim --exclusive npm-install:<dir>`, and run `verify --pid <pid>`.

## The Decoupling Principle

Before writing any import, literal value, or function call, apply this test:

> **"If we swapped out the implementation behind this (different provider, framework, library, or database), would this line need to change?"**

If yes, fix the coupling:

- **Concrete driver in a handler?** Use the abstract core interface instead.
- **Platform-specific API directly?** Accept it as an injectable parameter.
- **CSS class names in a component?** Use `getClassMap()` from `@molecule/app-ui`. Only ClassMap bond packages (such as `@molecule/app-ui-tailwind`) may contain CSS class names.
- **Raw SQL in handler code?** Use abstract `DataStore` methods.
- **Hardcoded user-facing text?** Use `t('key', values, { defaultValue })`.

## Project Overview

Composable, injectable TypeScript modules for full-stack applications:

- Backend packages: `@molecule/api-*`; Frontend packages: `@molecule/app-*`; shared dev tooling: `packages/tooling/*` (`stack: "tooling"`).
- **Core packages** define contracts (interfaces and accessors only, zero concrete implementation).
- **Bond packages** implement contracts and swap at runtime via `bond('category', provider)` (singleton) or `bond('category', 'name', provider)` (named multi-provider) at startup, resolved with `require('category')` or `get('category', 'name')`.

## Rules

### 1. Module Organization

Split code into logical modules. Never put implementation code in `index.ts`.

```text
src/
├── types.ts        # Types, interfaces, enums only
├── provider.ts     # Core: setProvider/getProvider/hasProvider; Bond: typed provider export
├── [feature].ts    # Feature-specific logic
├── utilities.ts    # Helper functions
└── index.ts        # ONLY `export * from './module.js'` (barrel exports only)
```

Always use `export * from './module.js'` in barrel files (never `export { name } from` or `export type { Name } from`).

### 2. ESM with `.js` Extensions

All relative and subpath imports must use `.js` extensions (TypeScript, ES2022, `NodeNext` resolution).

### 3. Typed Provider Exports

Every provider must export a typed constant: `export const provider: InterfaceType = { ... }`. Providers needing config or async setup should also expose `createProvider(options?)` beside a synchronous lazy-initialized `provider`. The core interface package is always a `peerDependency`. Return normalized core types, never raw vendor types, and read configuration via `@molecule/api-config` / env vars rather than hardcoded values.

### 4. No Concrete Dependencies in Core Packages

Core packages (`packages/api/core/*`, `packages/app/core/*`) contain only interfaces, types, and provider accessors: zero concrete library imports or vendor implementations.

### 5. No CSS Class Names Outside ClassMap Bonds

No CSS class names (`"flex"`, `"p-4"`, `"btn-primary"`, etc.) may appear in any package except ClassMap bond packages (such as `@molecule/app-ui-tailwind`, `@molecule/app-ui-tailwind-glass`, `@molecule/app-ui-nativewind`, `@molecule/app-styling-tailwind`, `@molecule/app-theme-nativewind`). Use `getClassMap()` from `@molecule/app-ui`.

- **No conflicting inline styles:** Inline styles override ClassMap classes (`background`, `border`, `color`, etc.). Only use inline `style` for runtime-computed values (such as dynamic dimensions or coordinates) that ClassMap does not manage.
- **Check definitions first:** Read the ClassMap bond definition (e.g. `@molecule/app-ui-tailwind/src/components.ts`) before using a helper instead of guessing what properties it sets.

### 6. No Raw SQL in Handlers

Handler code uses abstract `DataStore` methods (`findOne`, `findMany`, `create`, `updateById`, `deleteById`). Raw SQL belongs only in database bonds, migrations, or isolated query helpers.

### 7. No Hardcoded Storage

Never call `localStorage`, `sessionStorage`, or `AsyncStorage` directly. Accept a `StorageAdapter` parameter and default to in-memory storage.

### 8. All UI Text Through i18n

Never hardcode user-visible strings (labels, placeholders, messages, aria-labels). Use `t('key', values, { defaultValue: 'English fallback' })`. Translations live in companion locale bond packages (`@molecule/{stack}-locales-{name}`, 79 languages), never embedded in feature packages.

### 9. Exact Dependency Pinning

All versions in `dependencies`, `devDependencies`, and `optionalDependencies` must be exact (no `^`, `~`, `*`, `>=`, or ranges; `.npmrc` sets `save-exact=true`). Only `peerDependencies` may use ranges.

### 10. Package Naming

Package names are permanent public interfaces:

- Backend: `@molecule/api-*`, Frontend: `@molecule/app-*`, project dev tooling: `packages/tooling/` with `stack: "tooling"` (not offered as an app capability).
- Be unambiguous across ~1,000 packages: qualify generic nouns (`app-ai-chat`, not `app-chat`).
- Prefer adding a tightly coupled interface or extension to an existing package over minting a sibling whose name only makes sense with context.
- Avoid namespace collisions where a core or utility looks like a provider bond (`api-<category>-<provider>`): choose a name that clearly signals whether it is a core, provider, framework binding, or utility.

### 11. Cross-Stack Boundary

API packages cannot import `@molecule/app-*`, and App packages cannot import `@molecule/api-*` (enforced by ESLint).

### 12. JSDoc on All Exports

All exported functions, classes, interfaces, types, and constants require JSDoc (`@param`, `@returns` where applicable). Package `README.md` files are auto-generated from module and export JSDoc (`src/index.ts`): never hand-edit `README.md`.

### 13. Import Ordering

Sorted by `node:` builtins -> external packages -> `@molecule/*` -> relative paths (`eslint-plugin-simple-import-sort`).

### 14. No Silent Error Swallows

Never discard a caught error silently. Every `catch` / `.catch()` must bind the error (never bindingless `catch {}` or bare `.catch(() => {})`) and do one of:

1. **Re-throw** (optionally wrapped with `{ cause: error }`).
2. **Log with context and the actual `error`** (`logger.error` / `logger.warn` / `logger.debug` chosen by impact, naming the operation and resource).
3. **Explicit documented noop:** bind as `catch (_error)` with an inline comment explaining why ignoring is safe there.

### 15. External-State Bonds for Non-Regenerable State

`@molecule/api-project-archive` destroys originals after `result.verified`, capturing only from registered `ProjectExternalStateProvider` bonds. Every provider bond in a state-owning category (currently `database` and `uploads`) must either have a matching per-provider bond under `packages/api/bonds/project-archive-external-state/` or a documented exemption.

- **Configuration declares ownership; bonds never discover it.** Querying servers or filesystems cannot distinguish "owns nothing" from permission or path failures, which causes silent data loss. Only an explicit empty result from the injected resolver means "owns nothing"; invalid values (`undefined`, `''`, etc.) are errors.
- Enforced by `mlcl/scripts/check-external-state-coverage.mjs` (`npm run verify:external-state` and `mlcl` tests). Any new category whose data cannot be regenerated from source must be added to `STATE_OWNING`.

### 16. Keep Shared Packages Consumer-Agnostic

Never bake consumer-specific stream events, cards, or branding into shared packages (for example, do not add molecule.dev-specific events to `@molecule/app-ai-chat` or hardcode them in `@molecule/app-ide-react`). Use generic extension points such as `{ type: 'custom', name, data }` plus `registerCustomEventCard(name, factory)` and implement app specifics in the consuming app.

## Package Structure

```text
packages/
├── api/
│   ├── core/           # Abstract interfaces (database, emails, cache, ai, etc.)
│   ├── bonds/          # Provider implementations, grouped by category
│   ├── infrastructure/ # bond (wiring), resource (base resource)
│   ├── resources/      # Typed resources (user, project, device, etc.)
│   ├── middleware/     # Framework middleware wrappers
│   ├── utilities/      # Validation, JWT, password, etc.
│   ├── testing/        # Mock implementations and test helpers
│   ├── ci/             # CI integration packages
│   ├── staging/        # Staging driver implementations
│   └── locales/        # i18n translation packages
├── app/
│   ├── core/           # Abstract interfaces (ui, routing, state, etc.)
│   ├── bonds/          # Provider implementations
│   ├── infrastructure/ # bond (wiring)
│   ├── features/       # IDE, charts, maps, rich-text, video
│   ├── native/         # Device capabilities (camera, biometrics, etc.)
│   ├── frameworks/     # Framework bindings + UI (react, vue, svelte, solid, angular, react-native)
│   └── locales/        # i18n translation packages
└── tooling/            # Shared dev tooling (eslint-config)
```

## Key Patterns

- **Three-Layer Frontend:** Layer 1 framework-agnostic interfaces (`@molecule/app-ui`), Layer 2 framework bindings (`@molecule/app-ui-react`, `-vue`, `-svelte`, `-solid`, `-angular`, `-react-native`), Layer 3 styling providers (`@molecule/app-ui-tailwind`, etc.).
- **Single React Implementation for DOM and React Native:** React features (`features/*-react`) serve both React DOM and React Native (no `-react-native` feature ports; Vue, Svelte, Solid, and Angular keep their own ports held to React's output by conformance tests).
  - Features and `@molecule/app-ui-react` render renderer-neutral elements (`Box`, `Text`, `Pressable`, `TextField`, `Image`, `ScrollArea`, `Svg`, `Link`, `GlyphIcon`) imported from `@molecule/app-ui-react/elements` (types in `@molecule/app-ui` `elements.ts`; `react-native` export condition resolves native views and `./platform` resolves native overlay host).
  - `GlyphIcon` renders by ligature on web and by codepoint on native (`FontDefinition.glyphs` + `nativeFiles`).
  - Lowercase DOM JSX tags in `features/*-react` and kit components are banned by ESLint except the shrinking allowlist in `eslint-rules/intrinsic-jsx-pending.json` (currently 5 inherently web-only features and 0 kit components).
  - Inherently DOM features (canvas, maps, code editors, HTML5 drag-and-drop, media players) declare `webOnlyReason` in `mlcl/registry.json` (enforced by `mlcl/scripts/check-react-native-refusals.mjs`). Keep DOM-only APIs out of non-DOM features.
- **Composable `children`-First Components:** Exported non-void UI components across all frameworks accept and render `children` (or framework default slot) and merge `className` via `cm.cn(...)`. Avoid rigid named component-slot props; use compound sub-components (`npm run check:component-composability`).

## Design System

Always reference `DESIGN.md` when generating or modifying any UI component (colors, fonts, spacing, tokens; per-app overrides live in each project's `DESIGN.md`):

- 8px spacing grid (4px for tight spaces) and semantic status colors (`success`, `warning`, `error`, `info`).
- Include `data-mol-id` on interactive elements.
- Support both light and dark themes and WCAG AA contrast (4.5:1 body text, 3:1 large text).

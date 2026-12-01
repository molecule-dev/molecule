# molecule

1,900+ open-source, composable TypeScript packages on npm across 150+ capability categories. Every provider sits behind a swappable interface, and everything you ship is plain TypeScript you own and can run anywhere.

[Website](https://www.molecule.dev) · [Package Catalog](https://www.molecule.dev/packages) · [CLI & MCP (`mlcl`)](https://github.com/molecule-dev/mlcl) · [AI Agent Guide](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · [Existing-Project Guide](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md) · [Apache-2.0](LICENSE)

## How It Works

When you ask a coding agent to add auth, payments, email, uploads, search, analytics, or i18n, it usually burns tokens writing glue code tied directly to one vendor SDK. Later, swapping providers means rewriting it all over again.

Molecule replaces that boilerplate with 1,900+ tested, Apache-2.0 TypeScript packages split into **core interfaces** (`@molecule/api-database`, `@molecule/api-emails`, `@molecule/app-ui`, ...) and **swappable provider bonds** (PostgreSQL, MySQL, Stripe, Mailgun, SES, PostHog, React, Vue, Svelte, Solid, Angular, React Native, and hundreds more).

1. **Connect your agents once:** run `npx mlcl setup` to give Claude Code, Codex, Cursor, Gemini CLI, Copilot, OpenCode, and others the `molecule` MCP server, skills, and conventions.
2. **Prompt as usual:** ask your agent to _"add Stripe subscriptions"_ or _"switch email from Mailgun to SES"_. It searches the catalog, reads the source-generated docs, installs and wires the bond in `src/bonds/`, calls only the core interface, and runs `mlcl check` until typecheck, lint, build, and tests pass.
3. **Drop into existing apps or start fresh:** in an existing JS/TS codebase, Molecule writes only provider wiring under `src/bonds/` and a setup call, leaving your router, entry point, and tests alone. You can also spin up a fresh app that works straight out of the box with `npx mlcl create` or at [molecule.dev](https://www.molecule.dev), where Synthase builds in a live sandbox you can deploy or export anytime.

## Getting Started

### Connect your coding agents

Run once (machine-wide or for a single repo):

```bash
npx mlcl setup
```

If you only want one piece, run `npx mlcl mcp install` or `npx mlcl agent init`.

### Using the CLI or IDE directly

In any existing JS/TS repo with a `package.json` (whether Molecule created it or not):

```bash
npx mlcl search payments                            # find packages by capability
npx mlcl add @molecule/api-payments-stripe --inject # install + wire in src/bonds/
npx mlcl swap @molecule/api-database-mysql          # switch providers without touching app code
```

Starting a new app instead? Run `npx mlcl create` to compose one from the packages you need (or start from a starter template), or describe what you want at [www.molecule.dev](https://www.molecule.dev).

## Why Molecule

- **Built for real codebases, existing or new.** Drop polished capabilities straight into an existing B2B product, internal tool, or customer-facing app without rewriting your stack, or spin up a fresh app that works straight out of the box. Same packages and patterns from startup to enterprise.
- **No vendor lock-in.** Databases, auth, payments, email, storage, AI, analytics, and frontend frameworks all sit behind swappable bonds. Change the wiring, not your app.
- **Common capabilities are already built.** Auth and OAuth, payments, database migrations, i18n in dozens of languages, uploads, search, realtime, PDFs, push notifications, feature flags, analytics, logging, error tracking, accessibility, testing, and CI/CD are type-checked, linted, tested packages.
- **Faster and cheaper with coding agents.** Standard integrations are packages instead of burned tokens. Strict interfaces and docs generated from source let agents wire a package on the first try, even on smaller models.
- **Plain TypeScript you own.** Standard tooling, Apache-2.0, no proprietary runtime. Any [molecule.dev](https://www.molecule.dev) project exports as a standalone archive (source code, database dump, and `.env` files) that runs anywhere.
- **Feedback loop built in.** Analytics, error tracking, and user feedback are packages too. On molecule.dev, the AI reads real user signals, updates the app, ships, and measures again. Every fix to a package improves every project using it.

## For AI Agents

Molecule fits almost any JavaScript or TypeScript project (existing or new, B2B SaaS, API, web app, mobile app, or internal tool). Instead of writing boilerplate integrations or coupling directly to vendor SDKs, use `@molecule/*` packages through the `molecule` MCP server or `mlcl` CLI:

1. **Search before building a capability:** `npx mlcl search <capability>` (or the `search_packages` MCP tool).
2. **Read the package docs:** `npx mlcl docs @molecule/<name>`. Every package `README.md` is generated from its source JSDoc (install, API signatures, examples, providers, env vars, peer deps), so the docs match the code.
3. **Check working examples:** `npx mlcl examples "<feature>"` returns tested patterns with a map of where each file goes.
4. **Install and wire in one step:** `npx mlcl add @molecule/<name> --inject` installs the package and generates its provider wiring in `src/bonds/`.
5. **Call only the core interface:** import capability calls from `@molecule/api-*` or `@molecule/app-*` cores, never a vendor SDK directly.
6. **Swap providers cleanly:** `npx mlcl swap @molecule/<new-provider>` replaces a vendor without changing application code.
7. **Verify before finishing:** `npx mlcl check` runs the project's typecheck, lint, build, and tests and reports the first errors.

Why this works well for agents:

- Core packages export abstract types and signatures only, so there is no guesswork about how to call or implement a capability.
- Tiered discovery (catalog search first, then the full package `README.md`) keeps context small and accurate.
- The bond system, module layout, `UIClassMap` styling, and `t()` i18n follow the same conventions across all 1,900+ packages. Learn one and you know them all.

Full guide: [docs/AGENTS-AND-HARNESSES.md](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · Existing projects: [docs/INTEGRATE-EXISTING-APP.md](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md)

## Architecture

Every design rule comes from one test:

> **"If we swapped the implementation (different provider, different framework, different database), would this line need to change?"**
>
> If yes, fix it.

### The Bond System

```text
Core interface           Provider bond              Your application
-----------------        -----------------          -----------------
@molecule/api-database   api-database-postgresql    setStore(store)
                         api-database-mysql         // swap the import ^
                         api-database-sqlite        // nothing else changes
```

At startup, a bond wires the provider to the core interface:

```typescript
import { setPool, setStore } from '@molecule/api-database'
import { pool, store } from '@molecule/api-database-postgresql' // swap to -mysql or -sqlite

setPool(pool)
setStore(store)
```

Application code calls `@molecule/api-database` (`findMany`, `create`, `updateById`, ...), never the driver, so swapping vendors does not touch application code.

- **Core packages:** abstract interfaces only, zero implementation.
- **Bond packages:** concrete providers (PostgreSQL, Redis, Stripe, Mailgun, PostHog, etc.).
- **Runtime wiring:** `bond('category', provider)` from `@molecule/api-bond` registers a provider at startup. Each core wraps it in typed accessors (`setStore()`, `setTransport()`, ...), and consumers only call the core's functions.
- **Normalized contracts:** every provider for a category returns the same types. `findMany()` works the same on PostgreSQL, MySQL, or SQLite.

### Three-Layer Frontend

- **Layer 1 (agnostic interfaces):** `@molecule/app-ui`, `@molecule/app-routing`, `@molecule/app-state`, and 50+ frontend cores.
- **Layer 2 (framework bindings):** native idioms (hooks, composables, stores, signals, services) for React, Vue, Svelte, Solid, Angular, and React Native.
- **Layer 3 (library providers):** styling, state management, and utilities wired through bonds.

Swap frameworks by changing Layers 2 and 3; application logic stays the same.

### The N+M Styling Pattern

Instead of N frameworks × M styling libraries (`N*M` implementations), `UIClassMap` collapses styling to `N+M`. UI packages use abstract class tokens and ClassMap bonds resolve them to CSS classes. Adding a styling library takes one ClassMap; adding a framework takes one UI binding.

### i18n and Locale Bonds

Every package with user-facing text ships with a companion locale bond containing translations in dozens of languages. Feature packages use `t('key', values, { defaultValue: 'English' })` with no hardcoded strings. Locale bonds are pure data, so adding a language requires no code changes.

## Package Ecosystem

All packages are published to npm under `@molecule/*` and browsable in the [catalog](https://www.molecule.dev/packages).

### Backend (`@molecule/api-*`)

Core interfaces, provider bonds, typed resources, middleware, validation, testing utilities, CI/CD, staging environments, and locale packages:

| Area                      | Examples                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Data & storage            | Databases (PostgreSQL, MySQL, SQLite, DuckDB, D1, PGlite), caches (Redis, Memcached), object storage & uploads, search, migrations |
| Identity & security       | Auth, OAuth, sessions, passwords, RBAC, secrets, rate limiting, audit logs                                                         |
| Payments & billing        | Stripe, PayPal, Apple, Google, RevenueCat, subscriptions, invoicing                                                                |
| Messaging & realtime      | Email (Mailgun, SES, Resend, SendGrid), SMS, push notifications, webhooks, WebSockets                                              |
| Background & documents    | Queues, cron scheduling, PDFs, media processing                                                                                    |
| AI & agents               | Multi-provider LLMs, embeddings, vector stores, tool execution, agent workflows                                                    |
| Analytics & observability | Analytics (Mixpanel, PostHog, Axiom, custom), structured logging, error tracking, telemetry, feature flags                         |

### Frontend (`@molecule/app-*`)

Core interfaces, provider bonds, framework bindings (React, Vue, Svelte, Solid, Angular, React Native), and companion locale bonds:

| Area                  | Examples                                                                     |
| --------------------- | ---------------------------------------------------------------------------- |
| UI, styling & theming | Accessible component kits, `UIClassMap` styling bonds, themes, design tokens |
| App foundations       | Routing, state, forms, HTTP clients, auth, client storage                    |
| Rich features         | Charts, maps, rich text editors, data tables, calendars, file uploaders      |
| Device & platform     | Native mobile/device capabilities, push, offline storage, media              |

### Analytics

Backend (`@molecule/api-analytics`) and frontend (`@molecule/app-analytics`) follow the same bond pattern. Track user behavior, performance, business metrics, and infrastructure health against one interface, then wire Mixpanel, PostHog, Axiom, or a custom provider. Outgrow a provider, swap the bond, and keep your instrumentation.

### Standard Tooling

Nothing proprietary: strict TypeScript and ESM (Node.js >= 22), npm workspaces, your choice of frontend framework, Vite, Vitest, ESLint, Prettier, semantic versioning, conventional commits, exact dependency pinning, and CI/CD that works with any pipeline.

## Add Your Service to Molecule

Want your service or integration available to every Molecule application? Open a GitHub issue describing your service and how it works. We generate a conformant bond package and open a PR for review. Once merged, it publishes under `@molecule/*` and works with every project using that interface.

- **Service providers:** describe your API and auth flow, and we handle the bond implementation, docs, and publishing.
- **Developers:** missing a provider or integration? Open an issue or submit a PR against the public core interfaces.
- **Organizations:** build private bonds for internal services, proprietary databases, or custom infrastructure using the same contracts and patterns.

## Vision

### Today

1,900+ TypeScript packages across 150+ capability categories. Six frontend framework bindings. A CLI (`mlcl`) and MCP server so any coding agent can find, add, wire, and swap packages in any project, plus an IDE ([molecule.dev](https://www.molecule.dev)) where Synthase builds full-stack apps in a conversation. Source-generated docs for every package. Usable today for real applications.

### Where It's Going

- **Deeper AI integration:** structured architecture, normalized interfaces, source-synced docs, and consistent patterns so agents can maintain and migrate apps over their whole lifecycle, not just scaffold them.
- **Every language, every ecosystem:** the bond pattern (abstract interfaces, swappable providers, runtime wiring) is language-agnostic and designed to expand beyond TypeScript/Node.
- **Every platform:** the same composable architecture targeting web, mobile, desktop, edge, and future runtimes, with platform details isolated in provider bonds.
- **Enterprise:** private registries, organization-scoped packages, compliance bonds (SOC2, HIPAA, GDPR), security scanning, and enterprise support.
- **Community:** third-party bonds, community providers, and a marketplace built on universal interface contracts.
- **Self-improving:** every new provider bond makes every existing app more capable, and every new framework binding works with every existing ClassMap and locale bond.

## Development

```bash
git clone https://github.com/molecule-dev/molecule.git
cd molecule
npm install
npm run build         # Topological parallel build
npm test              # Vitest
npm run lint          # ESLint
npm run format:check  # Prettier
```

Molecule keeps its own `npm install` so local package links in a sibling workspace can use its source without changing its dependencies.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow.

## Contributing

We welcome contributions. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE), Copyright 2026 Molecule Dev, Inc.

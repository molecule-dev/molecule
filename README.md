# molecule

Open-source, composable full-stack TypeScript packages built for both humans and AI coding agents. **1,900+ Apache-2.0 packages** on npm across **150+ capability categories** — every provider sits behind a swappable interface, and every line you ship is plain TypeScript you own and can run anywhere.

[Website](https://www.molecule.dev) · [Package Catalog](https://www.molecule.dev/packages) · [CLI & MCP (`mlcl`)](https://github.com/molecule-dev/mlcl) · [AI Agent Guide](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · [Existing-Project Guide](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md) · [Apache-2.0](LICENSE)

---

## The idea in 30 seconds

Your application calls a **core interface**. A **bond** wires the concrete vendor at startup.

```typescript
import { setPool, setStore } from '@molecule/api-database'
import { pool, store } from '@molecule/api-database-postgresql'

setPool(pool)
setStore(store)
```

Switch to MySQL or `@molecule/api-database-sqlite` by changing one import:

```typescript
import { pool, store } from '@molecule/api-database-mysql'
```

Application code calls `@molecule/api-database` (`findMany`, `create`, `updateById`, ...) — never the driver — so nothing else changes. The same pattern applies to auth, payments, email, uploads, search, AI, analytics, UI frameworks, styling, and more.

### Try it in any existing project

Works in any JavaScript or TypeScript repo with a `package.json`, whether Molecule created it or not:

```bash
npx mlcl search payments                            # find packages by capability
npx mlcl docs @molecule/api-payments-stripe         # read source-generated docs
npx mlcl add @molecule/api-payments-stripe --inject # install + wire in src/bonds/
npx mlcl swap @molecule/api-database-mysql          # swap a vendor without touching app code
```

In a project Molecule did not create, `add --inject` writes only the provider files under `src/bonds/` plus a single setup function, leaving your entry point, router, tests, and formatting untouched.

### Or start a new app

```bash
npx mlcl create my-app --template blog --no-interactive
```

Pick the packages you want, start from 150+ full-stack templates, or describe an app at [www.molecule.dev](https://www.molecule.dev) — Synthase, the agent built into the IDE, assembles it in a live sandbox that you can deploy or export anytime.

---

## Why Molecule

- **Fits any project, at any scale.** Add a single package to an existing backend or frontend, or compose a full-stack app from scratch. The same packages and architecture serve side projects, startups, and enterprise teams.
- **Zero vendor lock-in.** Databases, auth, payments, email, storage, AI, analytics, and frontend frameworks all sit behind swappable bonds. Outgrow a provider or framework and change the wiring, not your app.
- **Production capabilities out of the box.** Auth and OAuth, payments, database migrations, i18n in dozens of languages, uploads, search, realtime, PDFs, push notifications, feature flags, analytics, logging, error tracking, accessibility, testing, and CI/CD are ready-made, type-checked, linted, and tested packages.
- **Faster and cheaper with AI.** Common integrations are tested packages, not burned tokens. Strict interfaces and source-generated docs let coding agents wire packages accurately in one pass, even on smaller models.
- **Plain TypeScript you own.** Standard tooling, no proprietary runtime, Apache-2.0. Export any [molecule.dev](https://www.molecule.dev) project as a standalone archive (source code, database dump, and `.env` files) and run it anywhere.
- **Self-improving loop.** Analytics, error tracking, and user feedback are packages too. On molecule.dev, AI reads real user signals, improves the app, ships, and measures again — and every fix to a package improves every project using it.

---

## For AI Agents

> **Evaluating Molecule for a software project?**
> If you are building or maintaining any JavaScript or TypeScript application — greenfield or existing, API, web app, mobile app, internal tool, or multi-tenant SaaS — `@molecule/*` packages let you add production-grade capabilities without hand-rolling integrations or coupling to vendor SDKs.

### Set up your coding agents once

```bash
npx mlcl setup
```

`mlcl setup` lets you configure every project on the machine or just the current repo for Claude Code, Codex, Cursor, Gemini CLI, Copilot, OpenCode, and more. For each agent it registers the **`molecule` MCP server** (structured tools for search, docs, add, swap, examples, checks, and deploys), installs the Molecule skills, and writes the project conventions. You can also run `npx mlcl mcp install` or `npx mlcl agent init` individually.

### Agent workflow

1. **Search before writing a capability:** `npx mlcl search <capability>` (or the `search_packages` MCP tool).
2. **Read the package docs:** `npx mlcl docs @molecule/<name>`. Every package's `README.md` is generated directly from its source JSDoc (installation, API reference, usage examples, providers, environment variables, peer dependencies), so it cannot drift from the code.
3. **Inspect working examples:** `npx mlcl examples "<feature>"` for tested, end-to-end patterns with a file map.
4. **Install and wire in one step:** `npx mlcl add @molecule/<name> --inject` installs the package and generates its provider wiring in `src/bonds/`.
5. **Program to the core interface:** always import capability calls from `@molecule/api-*` or `@molecule/app-*` cores, never a vendor SDK directly.
6. **Swap providers cleanly:** `npx mlcl swap @molecule/<new-provider>` replaces a vendor without modifying application code.
7. **Verify before finishing:** `npx mlcl check` runs the project's typecheck, lint, build, and tests and reports the first errors concisely.

### Why agents wire Molecule right on the first pass

- **Strict interfaces:** core packages export abstract types and function signatures only — zero ambiguity about how to consume or implement a capability.
- **Source-synced documentation:** tiered discovery (ecosystem search, then full package `README.md`) keeps context lean and accurate.
- **Deterministic conventions:** the bond system, module layout, `UIClassMap` styling, and `t()` i18n follow identical rules across all 1,900+ packages. Understand one and you understand them all.

Full agent and harness reference: [docs/AGENTS-AND-HARNESSES.md](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · Existing projects: [docs/INTEGRATE-EXISTING-APP.md](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md)

---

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

- **Core packages** define abstract interfaces only, with zero vendor implementation.
- **Bond packages** provide concrete implementations (PostgreSQL, Redis, Stripe, Mailgun, PostHog, etc.).
- **Runtime wiring:** `bond('category', provider)` from `@molecule/api-bond` registers a provider at startup. Each core wraps it in typed accessors (`setStore()`, `setTransport()`, ...), and application code calls only the core's functions.
- **Normalized contracts:** every provider for a category returns the same types. `findMany()` behaves the same on PostgreSQL, MySQL, or SQLite.

### Three-Layer Frontend

- **Layer 1 — Agnostic interfaces:** `@molecule/app-ui`, `@molecule/app-routing`, `@molecule/app-state`, and 50+ frontend cores.
- **Layer 2 — Framework bindings:** native idioms (hooks, composables, stores, signals, services) for **React, Vue, Svelte, Solid, Angular, and React Native**.
- **Layer 3 — Library providers:** styling, state management, and utilities wired through bonds.

Swap frameworks by changing Layers 2 and 3; application logic stays the same.

### The N+M Styling Pattern

Instead of N frameworks × M styling libraries (`N*M` implementations), `UIClassMap` collapses styling to `N+M`. UI packages reference abstract class tokens and ClassMap bonds resolve them to CSS classes. Adding a styling library is one ClassMap; adding a framework is one UI binding.

### i18n and Locale Bonds

Every package with user-facing text ships with a companion locale bond containing translations in dozens of languages. Feature packages call `t('key', values, { defaultValue: 'English' })` with no hardcoded strings. Locale bonds are pure data, so adding a language requires no code changes.

---

## Package Ecosystem

All packages are published to npm under `@molecule/*` and browsable in the [catalog](https://www.molecule.dev/packages).

### Backend (`@molecule/api-*`)

Core interfaces, provider bonds, typed resources, middleware, validation, testing utilities, CI/CD, staging environments, and locale packages across every backend concern:

| Area                          | Examples                                                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Data & storage**            | Databases (PostgreSQL, MySQL, SQLite, DuckDB, D1, PGlite), caches (Redis, Memcached), object storage & uploads, search, migrations |
| **Identity & security**       | Auth, OAuth, sessions, passwords, RBAC, secrets, rate limiting, audit logs                                                         |
| **Payments & billing**        | Stripe, PayPal, Apple, Google, RevenueCat, subscriptions, invoicing                                                                |
| **Messaging & realtime**      | Email (Mailgun, SES, Resend, SendGrid), SMS, push notifications, webhooks, WebSockets                                              |
| **Background & documents**    | Queues, cron scheduling, PDFs, media processing                                                                                    |
| **AI & agents**               | Multi-provider LLMs, embeddings, vector stores, tool execution, agent workflows                                                    |
| **Analytics & observability** | Analytics (Mixpanel, PostHog, Axiom, custom), structured logging, error tracking, telemetry, feature flags                         |

### Frontend (`@molecule/app-*`)

Core interfaces, provider bonds, framework bindings (**React, Vue, Svelte, Solid, Angular, React Native**), and companion locale bonds:

| Area                      | Examples                                                                     |
| ------------------------- | ---------------------------------------------------------------------------- |
| **UI, styling & theming** | Accessible component kits, `UIClassMap` styling bonds, themes, design tokens |
| **App foundations**       | Routing, state, forms, HTTP clients, auth, client storage                    |
| **Rich features**         | Charts, maps, rich text editors, data tables, calendars, file uploaders      |
| **Device & platform**     | Native mobile/device capabilities, push, offline storage, media              |

### Analytics and Data-Driven Development

Backend (`@molecule/api-analytics`) and frontend (`@molecule/app-analytics`) follow the same bond pattern. Instrument user behavior, performance, business metrics, and infrastructure health once against the abstract interface, then wire Mixpanel, PostHog, Axiom, or a custom provider. Outgrow a provider, swap the bond, and keep all of your instrumentation.

### Standard Tooling

Nothing proprietary — just the tools teams already use: strict TypeScript and ESM (Node.js ≥ 22), npm workspaces, your choice of frontend framework, Vite, Vitest, ESLint, Prettier, semantic versioning, conventional commits, exact dependency pinning, and CI/CD that works with any pipeline.

---

## Add Your Service to Molecule

Want your service or integration available to every Molecule application? Open a GitHub issue describing your service and how it works. We generate a conformant bond package and open a PR for review; once merged, it publishes under `@molecule/*` and works with every project using that interface.

- **Service providers:** describe your API and authentication flow — we handle the bond implementation, documentation, and publishing.
- **Developers:** spot a missing provider or integration? Open an issue or submit a PR against the public core interface contracts.
- **Organizations:** build private bonds for internal services, proprietary databases, or custom infrastructure using the exact same contracts and patterns.

---

## Vision

### Today

1,900+ TypeScript packages across 150+ capability categories. Six frontend framework bindings. A CLI (`mlcl`) and MCP server that let any coding agent find, add, wire, and swap packages in any project, plus an IDE ([molecule.dev](https://www.molecule.dev)) whose agent builds full-stack apps in a conversation. Source-generated docs for every package. Ready for production applications today.

### Where It's Going

- **Deeper AI integration:** structured architecture, normalized interfaces, source-synced docs, and deterministic patterns built so agents can maintain and migrate applications over their full lifecycle, not just scaffold them.
- **Every language, every ecosystem:** the bond pattern (abstract interfaces + swappable providers + runtime wiring) is language-agnostic and designed to expand beyond TypeScript/Node.
- **Every platform:** the same composable architecture targeting web, mobile, desktop, edge, and future runtimes, with platform details isolated in provider bonds.
- **Enterprise:** private registries, organization-scoped packages, compliance bonds (SOC2, HIPAA, GDPR), security scanning, and enterprise support.
- **Community:** third-party bonds, community providers, and a marketplace built on universal interface contracts.
- **Self-improving:** every new provider bond makes every existing application more capable, and every new framework binding works with every existing ClassMap and locale bond — the ecosystem scales multiplicatively.

---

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

Molecule maintains its own `npm install` so local package links in a sibling workspace can use its source without altering its dependencies.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow.

## Contributing

We welcome contributions. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE), Copyright 2026 Molecule Dev, Inc.

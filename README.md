# molecule

2,100+ free, open-source building blocks across 180+ categories for almost any web, mobile, or backend app.

Drop polished features and infrastructure into your existing app in minutes, or build a fresh one from scratch. Every piece is swappable, so changing tools or providers later never means rewriting your app.

[Website](https://www.molecule.dev) · [Catalog](https://www.molecule.dev/packages) · [CLI & MCP (`mlcl`)](https://github.com/molecule-dev/mlcl) · [For AI Agents](#for-ai-agents) · [Apache-2.0](LICENSE)

## Why Molecule

**Drops into existing apps**

- Built for B2B products, internal tools, and customer apps.
- Leaves your existing router, entry point, and tests alone.

**Works out of the box for brand-new apps too**

- Compose a fresh full-stack app from the packages you need with `npx mlcl create` or at [molecule.dev](https://www.molecule.dev).

**Zero lock-in**

- Every backend service, frontend framework, styling library, and integration sits behind a swappable interface.
- Change one connection instead of rewriting your app.

**Covers the full stack**

- 2,100+ tested packages across 180+ categories, growing daily.
- Backend infrastructure, APIs, rich UI features, native mobile tools, translations in dozens of languages, testing, and CI/CD.

**Faster and cheaper with AI**

- Agents install tested packages instead of burning tokens rebuilding common features from scratch.
- Docs generated from source let even smaller models wire packages cleanly.

**Plain code you own**

- Apache-2.0, standard tools, no proprietary runtime.
- TypeScript (Express, Hono on Node.js, Bun, Cloudflare Workers, and Deno, Fastify, and NestJS), Python (FastAPI), Go, Rust (Axum), Ruby on Rails, Java (Spring Boot), Elixir (Phoenix), PHP (Laravel), and C# (ASP.NET Core) backends, Tauri v2 desktop, plus 13 web, SSR, and native frontend stacks on `main`, with agents working around the clock to ensure exact parity and instant swappability across every stack.
- Export any [molecule.dev](https://www.molecule.dev) project anytime.

**Tested before and after you ship**

- Analytics, error tracking, and uptime monitoring are swappable packages too.
- On molecule.dev, built-in checks and autoruns catch regressions after edits and deploys.

## Quick Start

### 1. Connect your AI coding tools

Works with Claude Code, Codex, Cursor, Copilot, Gemini CLI, OpenCode, and more:

```bash
npx mlcl setup
```

### 2. Ask your agent for what you need

- _"Add a data table with search, filters, and translations"_
- _"Add Stripe subscriptions"_
- _"Switch our email from Mailgun to AWS SES"_

Your agent finds the right packages, wires them up, and verifies tests pass.

Prefer building in the browser? Open [molecule.dev](https://www.molecule.dev). (You can also run [mlcl](https://github.com/molecule-dev/mlcl) commands directly; see [For AI Agents](#for-ai-agents).)

## What's Included

A sample of the 2,100+ packages across 180+ categories, growing daily ([browse full catalog](https://www.molecule.dev/packages)):

| Backend (`@molecule/api-*`) | Examples                                                                   |
| --------------------------- | -------------------------------------------------------------------------- |
| Databases & storage         | PostgreSQL, MySQL, SQLite, DuckDB, Redis, file uploads, search, migrations |
| Logins & security           | Auth, OAuth, sessions, roles, secrets, rate limiting, audit logs           |
| Payments & billing          | Stripe, PayPal, Apple, Google, RevenueCat, subscriptions, invoicing        |
| Email & messaging           | Mailgun, AWS SES, Resend, SendGrid, SMS, push, webhooks, WebSockets        |
| Jobs & files                | Queues, cron, PDFs, media processing                                       |
| AI & automation             | Multi-provider LLMs, embeddings, vector search, agent workflows            |
| Analytics & ops             | Mixpanel, PostHog, Axiom, logging, error tracking, feature flags           |

| Frontend (`@molecule/app-*`) | Examples                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| Web & SSR frameworks         | React, Vue, Svelte, Solid, Angular, Next.js, Astro, SvelteKit, Nuxt                             |
| Native & cross-platform      | React Native, Swift (SwiftUI), Flutter (Dart), Kotlin (Compose Multiplatform), Tauri v2 desktop |
| UI & themes                  | Accessible components, themes, swappable styling (`UIClassMap`)                                 |
| App basics                   | Routing, state, forms, API clients, login flows, storage                                        |
| Rich features                | Charts, maps, rich text, data tables, calendars, uploaders                                      |
| Mobile & device              | Native APIs, push notifications, offline storage, media                                         |

Default TypeScript stack: TypeScript, Node.js (>= 22), Vite, Vitest, ESLint, Prettier, any CI/CD.

### Backend runtimes

All 12 backend stacks and Tauri v2 desktop live on `main`, with agents working around the clock to ensure exact parity across every stack for instant swappability without rewriting application code:

| Stack                | Runtime / Framework                    | Pull Requests                                                                                                                                                                                                                                  |
| -------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript (Node.js) | Express                                | Default                                                                                                                                                                                                                                        |
| TypeScript (Hono)    | Node.js, Bun, Cloudflare Workers, Deno | Merged ([molecule #65](https://github.com/molecule-dev/molecule/pull/65) · [mlcl #4](https://github.com/molecule-dev/mlcl/pull/4))                                                                                                             |
| TypeScript (Fastify) | Fastify 5                              | Merged ([molecule #75](https://github.com/molecule-dev/molecule/pull/75) · [mlcl #10](https://github.com/molecule-dev/mlcl/pull/10))                                                                                                           |
| TypeScript (NestJS)  | NestJS 12                              | Merged ([molecule #76](https://github.com/molecule-dev/molecule/pull/76) · [mlcl #12](https://github.com/molecule-dev/mlcl/pull/12))                                                                                                           |
| Python               | FastAPI                                | Merged ([molecule #61](https://github.com/molecule-dev/molecule/pull/61), [#67](https://github.com/molecule-dev/molecule/pull/67) · [mlcl #1](https://github.com/molecule-dev/mlcl/pull/1), [#5](https://github.com/molecule-dev/mlcl/pull/5)) |
| Go                   | `net/http`                             | Merged ([molecule #64](https://github.com/molecule-dev/molecule/pull/64) · [mlcl #3](https://github.com/molecule-dev/mlcl/pull/3))                                                                                                             |
| Rust                 | Axum                                   | Merged ([molecule #63](https://github.com/molecule-dev/molecule/pull/63) · [mlcl #2](https://github.com/molecule-dev/mlcl/pull/2))                                                                                                             |
| Ruby                 | Ruby on Rails                          | Merged ([molecule #79](https://github.com/molecule-dev/molecule/pull/79) · [mlcl #16](https://github.com/molecule-dev/mlcl/pull/16))                                                                                                           |
| Java                 | Spring Boot (JVM 21+)                  | Merged ([molecule #72](https://github.com/molecule-dev/molecule/pull/72) · [mlcl #7](https://github.com/molecule-dev/mlcl/pull/7))                                                                                                             |
| Elixir               | Phoenix / OTP                          | Merged ([molecule #78](https://github.com/molecule-dev/molecule/pull/78) · [mlcl #14](https://github.com/molecule-dev/mlcl/pull/14))                                                                                                           |
| PHP                  | Laravel                                | Merged ([molecule #77](https://github.com/molecule-dev/molecule/pull/77) · [mlcl #15](https://github.com/molecule-dev/mlcl/pull/15))                                                                                                           |
| C#                   | ASP.NET Core (.NET 10)                 | Merged ([molecule #70](https://github.com/molecule-dev/molecule/pull/70) · [mlcl #6](https://github.com/molecule-dev/mlcl/pull/6))                                                                                                             |
| Desktop              | Tauri v2 (embedded Rust Axum + web)    | Merged ([molecule #74](https://github.com/molecule-dev/molecule/pull/74) · [mlcl #9](https://github.com/molecule-dev/mlcl/pull/9))                                                                                                             |

### Web, SSR, and native frontends

All 13 frontend stacks live on `main` behind the same core interfaces, with agents working around the clock to guarantee exact parity and instant swappability across every target:

| Stack                              | Target                                        | Pull Requests                                                                                                                        |
| ---------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| React, Vue, Svelte, Solid, Angular | Web SPAs (`UIClassMap`)                       | Default                                                                                                                              |
| React Native                       | iOS, Android, Web (`react-native-web`)        | Default                                                                                                                              |
| Next.js (App Router)               | SSR / Full-stack React                        | Merged ([molecule #73](https://github.com/molecule-dev/molecule/pull/73) · [mlcl #11](https://github.com/molecule-dev/mlcl/pull/11)) |
| Astro                              | Content / Islands (React, Vue, Svelte, Solid) | Merged ([mlcl #13](https://github.com/molecule-dev/mlcl/pull/13))                                                                    |
| SvelteKit                          | SSR / Full-stack Svelte                       | Merged ([molecule #80](https://github.com/molecule-dev/molecule/pull/80) · [mlcl #17](https://github.com/molecule-dev/mlcl/pull/17)) |
| Nuxt                               | SSR / Full-stack Vue                          | Merged ([molecule #81](https://github.com/molecule-dev/molecule/pull/81) · [mlcl #18](https://github.com/molecule-dev/mlcl/pull/18)) |
| Swift (SwiftUI)                    | Native Apple (iOS, macOS via SwiftPM)         | Merged ([molecule #83](https://github.com/molecule-dev/molecule/pull/83) · [mlcl #19](https://github.com/molecule-dev/mlcl/pull/19)) |
| Flutter (Dart)                     | Web, iOS, Android, Desktop                    | Merged ([molecule #71](https://github.com/molecule-dev/molecule/pull/71) · [mlcl #8](https://github.com/molecule-dev/mlcl/pull/8))   |
| Kotlin (Compose Multiplatform)     | Android, iOS, Desktop, Web (Wasm)             | Merged ([molecule #82](https://github.com/molecule-dev/molecule/pull/82) · [mlcl #20](https://github.com/molecule-dev/mlcl/pull/20)) |

## How It's Built

### Core + Bond pattern

Every capability is split into a **core** interface (`@molecule/api-database`) and a **bond** for a specific vendor (`@molecule/api-database-postgresql`).

```typescript
import { setPool, setStore } from '@molecule/api-database'
import { pool, store } from '@molecule/api-database-postgresql' // swap to -mysql or -sqlite

setPool(pool)
setStore(store)
```

Your app only calls the core (`findMany`, `create`, `updateById`). Swap the bond import to change providers.

### Frontend, styling, and translations

**Swappable frontends**

- React, Vue, Svelte, Solid, Angular, React Native, Next.js, Astro, SvelteKit, Nuxt, SwiftUI, Flutter, and Kotlin Compose share the same core interfaces.

**Swappable styling**

- `UIClassMap` lets any styling library work across every framework.

**Built-in translations**

- UI packages ship with pure-data locale packs in dozens of languages.

## Add Your Service

**Service providers**

- Open a GitHub issue with your API and auth flow.
- We build, document, and publish the bond under `@molecule/*`.

**Developers**

- Open an issue or PR against any public core interface.

**Companies**

- Build private bonds for internal services using the same contracts.

## Roadmap

### Today

- 2,100+ packages across 180+ categories, with 12 backend stacks (TypeScript Express, Hono on Node.js/Bun/Deno/Cloudflare Workers, Fastify, NestJS, Python FastAPI, Go, Rust Axum, Ruby on Rails, Java Spring Boot, Elixir Phoenix, PHP Laravel, and C# ASP.NET Core) and Tauri v2 desktop on `main`.
- 13 web, SSR, and native frontend stacks (React, Vue, Svelte, Solid, Angular, React Native, Next.js, Astro, SvelteKit, Nuxt, SwiftUI, Flutter, and Kotlin Compose Multiplatform), CLI + MCP server, source-generated docs, and [molecule.dev](https://www.molecule.dev).

### Multi-runtime parity

Agents work around the clock to guarantee exact parity across every stack for instant swappability:

- **Backends on `main`:** TypeScript (Express, Hono on Node.js/Bun/Cloudflare Workers/Deno, Fastify, NestJS), Python (FastAPI), Go, Rust (Axum), Ruby on Rails, Java (Spring Boot), Elixir (Phoenix), PHP (Laravel), and C# (ASP.NET Core).
- **Desktop on `main`:** Tauri v2 with embedded Rust Axum API and web frontend.
- **Frontends on `main`:** React, Vue, Svelte, Solid, Angular, React Native, Next.js, Astro, SvelteKit, Nuxt, Swift (SwiftUI), Flutter (Dart), and Kotlin (Compose Multiplatform).

### Next

- Deeper agent maintenance and automated cross-stack migrations.
- Enterprise compliance (SOC2, HIPAA, GDPR), private registries, and a bond marketplace.

## For AI Agents

Fits almost any web, mobile, desktop, or API project (12 backend stacks across TypeScript, Python, Go, Rust, Ruby, Java, Elixir, PHP, and C#, Tauri v2 desktop, and 13 web/SSR/native frontend stacks on `main`, with agents working around the clock for exact parity and instant swappability across every stack). Use `@molecule/*` packages via the `molecule` MCP server or `mlcl` CLI instead of hand-writing integrations.

- Strict abstract core types with docs generated from `src/index.ts` JSDoc.
- Uniform bond, `UIClassMap`, and `t()` conventions across all 2,100+ packages.
- Always call `@molecule/api-*` and `@molecule/app-*` cores directly, never vendor SDKs.
- `add --inject` wires providers in `src/bonds/` without changing existing routers, entry points, or tests.

| Step           | Command                                          | What it does                                                        |
| -------------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| Setup          | `npx mlcl setup`                                 | Configures MCP server, skills, and project conventions              |
| Search         | `npx mlcl search <capability>`                   | Finds packages by capability (or `search_packages` in MCP)          |
| Docs           | `npx mlcl docs @molecule/<name>`                 | Reads source-generated API, examples, env vars, peer deps           |
| Contracts      | `npx mlcl docs @molecule/<name> --view contract` | Resolves installed TypeScript types, signatures, and behavior notes |
| Install & wire | `npx mlcl add @molecule/<name> --inject`         | Installs package and wires provider in `src/bonds/`                 |
| Swap provider  | `npx mlcl swap @molecule/<new-provider>`         | Switches vendors without touching app code                          |
| Verify         | `npx mlcl check`                                 | Runs typecheck, lint, build, and tests                              |
| New project    | `npx mlcl create`                                | Scaffolds a fresh app                                               |

Guides: [AGENTS-AND-HARNESSES.md](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · [INTEGRATE-EXISTING-APP.md](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md)

## Development

```bash
git clone https://github.com/molecule-dev/molecule.git
cd molecule
npm install
npm run build
npm test
npm run lint
npm run format:check
```

Molecule keeps its own `npm install` so sibling workspaces can link its source without changing its dependencies.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE) (Copyright 2026 Molecule Dev, Inc.)

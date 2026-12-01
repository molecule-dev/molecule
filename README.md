# molecule

1,900+ open-source TypeScript packages on npm across 150+ categories. Every provider sits behind a swappable interface, and all code is plain TypeScript you own.

[Website](https://www.molecule.dev) · [Catalog](https://www.molecule.dev/packages) · [CLI & MCP (`mlcl`)](https://github.com/molecule-dev/mlcl) · [Agent Guide](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · [Existing Apps](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md) · [Apache-2.0](LICENSE)

## How It Works

Instead of letting coding agents rewrite auth, payments, email, storage, search, analytics, or i18n against a single vendor SDK, give them tested `@molecule/*` packages split into **core interfaces** and **swappable provider bonds**.

1. **Connect your agents once:** run `npx mlcl setup` for Claude Code, Codex, Cursor, Gemini CLI, Copilot, OpenCode, and others.
2. **Prompt as usual:** ask for _"Stripe billing"_ or _"switch email from Mailgun to SES"_. Your agent finds the package, reads its source-generated docs, wires the bond in `src/bonds/`, calls only the core interface, and runs `mlcl check`.
3. **Use it anywhere:** drops into existing JS/TS apps without touching your router, entry point, or tests. Also builds fresh apps that work straight out of the box via `npx mlcl create` or [molecule.dev](https://www.molecule.dev).

## Getting Started

Connect your coding agents (machine-wide or per repo):

```bash
npx mlcl setup
```

Or use the CLI directly in any repo with a `package.json`:

```bash
npx mlcl search payments                            # find packages by capability
npx mlcl add @molecule/api-payments-stripe --inject # install + wire in src/bonds/
npx mlcl swap @molecule/api-database-mysql          # swap providers, zero app edits
```

Need just one setup step? Run `npx mlcl mcp install` or `npx mlcl agent init`. Starting fresh? Run `npx mlcl create` or open [www.molecule.dev](https://www.molecule.dev).

## Why Molecule

- **Drops into existing apps.** Add polished capabilities to a B2B product, internal tool, or customer app without rewriting your stack, or start a new app from scratch.
- **No vendor lock-in.** Databases, auth, payments, email, storage, AI, analytics, and UI frameworks sit behind swappable bonds. Change the wiring, not your code.
- **Ready-made fundamentals.** Auth/OAuth, payments, migrations, i18n (dozens of languages), uploads, search, realtime, PDFs, push, feature flags, analytics, error tracking, accessibility, testing, and CI/CD.
- **Built for coding agents.** Packages cost fewer tokens than hand-rolled glue code, and source-generated docs let even smaller models wire them on the first try.
- **Plain TypeScript you own.** Apache-2.0, standard Node/TS tooling, zero proprietary runtime. Export any [molecule.dev](https://www.molecule.dev) project (code, DB dump, `.env`) anytime.
- **Closed feedback loop.** Analytics, error tracking, and user feedback are packages too. On molecule.dev, AI reads real usage, ships fixes, and re-measures.

## For AI Agents

Molecule fits almost any JS/TS codebase (existing or new, B2B SaaS, API, web, mobile, internal tools). Use `@molecule/*` packages via the `molecule` MCP server or `mlcl` CLI instead of writing vendor glue code:

1. **Search first:** `npx mlcl search <capability>` (or `search_packages` MCP tool).
2. **Read the docs:** `npx mlcl docs @molecule/<name>` (generated from `src/index.ts` JSDoc: API, examples, env vars, peer deps).
3. **Check examples:** `npx mlcl examples "<feature>"` for tested patterns with file maps.
4. **Install and wire:** `npx mlcl add @molecule/<name> --inject` writes provider wiring in `src/bonds/`.
5. **Call the core, never the vendor SDK:** import from `@molecule/api-*` or `@molecule/app-*` cores.
6. **Swap vendors cleanly:** `npx mlcl swap @molecule/<new-provider>`.
7. **Verify:** `npx mlcl check` runs typecheck, lint, build, and tests and reports the first errors.

Core packages expose abstract types only, docs never drift from source, and every package follows the same bond, `UIClassMap`, and `t()` conventions. Learn one, know all 1,900+.

More: [AGENTS-AND-HARNESSES.md](https://github.com/molecule-dev/mlcl/blob/main/docs/AGENTS-AND-HARNESSES.md) · [INTEGRATE-EXISTING-APP.md](https://github.com/molecule-dev/mlcl/blob/main/docs/INTEGRATE-EXISTING-APP.md)

## Architecture

One design rule:

> **"If we swapped the provider, framework, or database, would this line need to change?"** If yes, fix it.

### Bonds

```typescript
import { setPool, setStore } from '@molecule/api-database'
import { pool, store } from '@molecule/api-database-postgresql' // swap to -mysql or -sqlite

setPool(pool)
setStore(store)
```

- **Cores** export abstract interfaces only (`@molecule/api-database`, `@molecule/api-analytics`, etc.).
- **Bonds** provide concrete vendors (PostgreSQL, Redis, Stripe, Mailgun, PostHog, Axiom, etc.).
- **Wiring** registers providers once at startup via `@molecule/api-bond` and typed core setters (`setStore()`, `setTransport()`, ...).
- **Normalized APIs** mean `findMany()` returns the same types on PostgreSQL, MySQL, or SQLite.

### Frontend, Styling, and i18n

- **Three-layer frontend:** agnostic cores (`@molecule/app-ui`, routing, state) -> framework bindings (React, Vue, Svelte, Solid, Angular, React Native) -> library provider bonds. Swap frameworks without rewriting app logic.
- **N+M styling:** `UIClassMap` maps abstract tokens to CSS classes, turning N frameworks x M styling libraries into N+M packages.
- **i18n locale bonds:** UI text uses `t('key', values, { defaultValue: 'English' })` with pure-data locale bonds in dozens of languages.

## Package Ecosystem

Browse all 1,900+ packages at [molecule.dev/packages](https://www.molecule.dev/packages).

### Backend (`@molecule/api-*`)

| Area                 | Examples                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| Data & storage       | PostgreSQL, MySQL, SQLite, DuckDB, D1, PGlite, Redis, Memcached, object storage, search, migrations |
| Identity & security  | Auth, OAuth, sessions, passwords, RBAC, secrets, rate limiting, audit logs                          |
| Payments & billing   | Stripe, PayPal, Apple, Google, RevenueCat, subscriptions, invoicing                                 |
| Messaging & realtime | Email (Mailgun, SES, Resend, SendGrid), SMS, push, webhooks, WebSockets                             |
| Background & docs    | Queues, cron, PDFs, media processing                                                                |
| AI & agents          | Multi-provider LLMs, embeddings, vector stores, tools, agent workflows                              |
| Analytics & ops      | Analytics (Mixpanel, PostHog, Axiom, custom), logging, error tracking, telemetry, feature flags     |

### Frontend (`@molecule/app-*`)

| Area              | Examples                                                                     |
| ----------------- | ---------------------------------------------------------------------------- |
| Frameworks        | React, Vue, Svelte, Solid, Angular, React Native                             |
| UI & styling      | Accessible component kits, `UIClassMap` styling bonds, themes, design tokens |
| App foundations   | Routing, state, forms, HTTP clients, auth, client storage                    |
| Rich features     | Charts, maps, rich text, data tables, calendars, file uploaders              |
| Device & platform | Native mobile/device APIs, push, offline storage, media                      |

Standard stack throughout: strict TypeScript, ESM, Node.js >= 22, npm workspaces, Vite, Vitest, ESLint, Prettier, exact pins, any CI/CD.

## Add Your Service

- **Service providers:** open a GitHub issue with your API and auth flow; we build, document, and publish the bond under `@molecule/*`.
- **Developers:** open an issue or PR against any public core interface.
- **Organizations:** build private bonds for internal services using the exact same contracts.

## Roadmap

- **Today:** 1,900+ TypeScript packages, 6 frontend frameworks, CLI + MCP server, source-generated docs, and the [molecule.dev](https://www.molecule.dev) IDE.
- **Next:** deeper agent lifecycle maintenance/migrations, more languages beyond TypeScript/Node, desktop/edge platforms, enterprise compliance bonds (SOC2, HIPAA, GDPR) and private registries, and a community bond marketplace.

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

Molecule keeps its own `npm install` so sibling workspaces can link its source without changing its dependencies.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE) (Copyright 2026 Molecule Dev, Inc.)

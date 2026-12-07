# API runtime compatibility

[The machine-checked package inventory](runtime-matrix.json) records every
`@molecule/api-*` workspace. Each entry has a classification for Node, Bun,
Cloudflare Workers, and Deno. Treat the inventory as a static audit. Use the
runtime conformance suite for evidence that an application or bond executes.

| Classification         | Meaning                                                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `portable-candidate`   | No blocker was found by the package source scan.                                                                                                |
| `needs-validation`     | A runtime dependency, platform service, native addon, dynamic import, or Node API on Bun/Deno needs a runtime test.                             |
| `requires-node-compat` | The package graph contains Node APIs and requires Workers' `nodejs_compat` flag. Verify actual behavior with the selected compatibility date.   |
| `unsupported`          | The package graph uses Express runtime middleware, native addons on Workers, APIs unavailable on Workers, or APIs exclusive to another runtime. |

The checker distinguishes type-only imports from executable code. It recognizes
runtime imports and reexports, literal `require()` and `import()` calls, Node
globals, common native addons, framework imports, and runtime-specific imports.
Some native addons support Node, Bun, and Deno via Node-API. They still require a
test on each target with the pinned addon version.

Limitations move through bare imports of other workspace packages. A package
subpath can have different requirements from its main entry. For example, D1
uses the SQLite store subpath, which shares the dialect and does not load the
native SQLite driver. The checker records subpath imports separately so they can
be reviewed. Type declarations, peer dependencies, and imports constructed from
runtime values may need additional inspection. External SDKs need their own
runtime evidence. D1 requires a database binding and the Cloudflare scheduler
runs from the Worker's scheduled-event handler.

Run `npm run check:api-runtime-matrix -- --write` after changing an API package,
review the resulting inventory diff, and commit it with the affected code. CI
recomputes the inventory and fails on drift or duplicate package names.

## Hono conformance

The [Hono workflow](../../.github/workflows/hono-runtime.yml) executes the same
HTTP contract against four runtime processes. The contract uses the production
Molecule auth and Fetch clients, account and device resources, and each
runtime's database bond.

| Runtime            | HTTP host                 | Databases exercised   |
| ------------------ | ------------------------- | --------------------- |
| Node               | Hono's Node listener      | SQLite and PostgreSQL |
| Bun                | `Bun.serve`               | SQLite and PostgreSQL |
| Deno               | `Deno.serve`              | SQLite and PostgreSQL |
| Cloudflare Workers | Miniflare running workerd | Local D1              |

The suite covers registration, sign-in, session cookies, profile CRUD, device
sessions, CORS preflights, Express-format signed cookies, opaque error payloads,
AES-GCM, and parameterized SQL. The Workers test also dispatches a scheduled
event and checks its write to D1.

Use `node scripts/test-hono-runtime.mjs <runtime>` after building the tested
packages. The process runtimes exercise SQLite by default. Set
`HONO_TEST_POSTGRES` to a local test server with permission to create and drop
test-owned databases to exercise PostgreSQL. Workers use the compatibility date
and `nodejs_compat` configuration in the test harness.

The [MLCL browser matrix](https://github.com/molecule-dev/mlcl/pull/4) also
drives fresh full-stack React scaffolds in Chromium against each native host.
It builds the companion Molecule package versions from a pinned source revision.
See the [live verification receipts](./runtime-evidence/) for the database,
Docker service, and configured vendor results.

For resources with prebuilt Express routers, import the resource's
`/mount.js` entry and call its `mount…Routes` function with a Molecule resource
router. The Express factory calls the same function. The Fetch entry avoids
loading Express and keeps the existing route paths, validators, and
authorization middleware.

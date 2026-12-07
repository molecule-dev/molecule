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

---
'@molecule/eslint-config': patch
'@molecule/app-vite-config-default': patch
'@molecule/app-markdown-react-markdown': minor
'@molecule/api-text-provenance-overlap': minor
'@molecule/api-agent-transcript-codex': patch
'@molecule/api-agent-transcript-autodetect': patch
'@molecule/app-margin-notes-html': patch
---

Ignore generated Playwright, coverage, cache, and staging directories in ESLint config, make Vite dev-server auto-open headless-safe, add browser-only `/component` and code-split `/lazy` entries to `@molecule/app-markdown-react-markdown`, add `createProvider()` to `@molecule/api-text-provenance-overlap`, and clarify runnable examples and JSDoc contracts across transcript, provenance, and margin-notes packages.

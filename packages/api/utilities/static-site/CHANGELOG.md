# @molecule/api-static-site

## 1.0.0

- Initial release with static site build orchestration, config and URL normalization, feed/sitemap/manifest emission, and a live-reload preview server under `./dev`.
- Drain in-flight initial builds cleanly and keep signal handlers active across repeated `SIGTERM`/`SIGINT` signals during dev-server shutdown.
- Harden build and dev-server runtime safety: resolve relative directory overrides against `rootDir`, reject canonical/symlink output overlaps with source directories, keep `.env` loading isolated through verification, make `defaultRender()` promise-aware, derive `llms.txt` links from emitted Markdown copies, emit RFC 4287 Atom author/timestamp metadata, unwind dev-server startup failures cleanly, and await queued rebuilds accurately.

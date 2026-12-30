# @molecule/api-static-site

## 1.0.0

- Initial release with static site build orchestration, config and URL normalization, feed/sitemap/manifest emission, and a live-reload preview server under `./dev`.
- Drain in-flight initial builds cleanly and keep signal handlers active across repeated `SIGTERM`/`SIGINT` signals during dev-server shutdown.

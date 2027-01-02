# @molecule/app-vite-config-default

## 1.14.6

### Patch Changes

- Clarify first-read query resource projections and Vite dev/preview port configuration contracts.

## 1.14.5

### Patch Changes

- Raise default app Vitest testTimeout to 15s to prevent 5s flakes during concurrent checks on 2-vCPU environments.

## 1.14.4

### Patch Changes

- Add boolean `isLoading` across query clients and framework hooks, unify `VITE_API_URL` and `VITE_API_PROXY_TARGET` API-base/proxy resolution, and keep targeted narrow `read_file` windows bounded.

## 1.14.3

### Patch Changes

- Ignore generated Playwright, coverage, cache, and staging directories in ESLint config, make Vite dev-server auto-open headless-safe, add browser-only `/component` and code-split `/lazy` entries to `@molecule/app-markdown-react-markdown`, add `createProvider()` to `@molecule/api-text-provenance-overlap`, and clarify runnable examples and JSDoc contracts across transcript, provenance, and margin-notes packages.

## 1.14.2

### Patch Changes

- Raise default Vite `build.chunkSizeWarningLimit` to 1000 kB so standard full-stack app shells build without spurious 500 kB chunk warnings.

## 1.14.1

### Patch Changes

- Serve a self-unregistering service worker and web app manifest during `vite` dev so stale preview workers do not hijack development and PWA install prompts work in dev.

## 1.14.0

### Minor Changes

- Inject the app version from `package.json` into Vite builds and initialize `createWebVersionProvider()` from it automatically.

## 1.13.2

### Patch Changes

- Harden HTML sanitization budgets, IPv6/pinned-IP SSRF guards, email validation performance, public status-page field redaction, SSR DOMPurify fail-closed behavior, and default production sourcemap output.

## 1.13.1

### Patch Changes

- Harden authentication sessions, payment verification ownership, Web Push SSRF checks, health probe detail redaction, rate-limit scope isolation, SQLite permissions, PostgreSQL SSL URL detection, and push service-worker redirect sanitization.

## 1.13.0

### Minor Changes

- Add `createLazyStore`, `getRelativeTimeParts` and `<RelativeTime now>`, keyboard shortcut filter/overlay/control guards, custom upload transports with structured error and late-success handling, virtual scroll `scrollMargin`/`initialRect`/test provider support, configurable PWA registration, flexible Vite PWA/plugin options including `precacheAppChunks`, and browser `Notification` feature detection.

## 1.12.1

### Patch Changes

- Ignore test-only helper modules in `src/` during unreached-source checks and automatically precache dynamically imported JS chunks from packages declaring `molecule.pwaPrecache`.

## 1.12.0

### Minor Changes

- Add `pwa` options (`precache`, `runtimeCaching`, `maximumFileSizeToCacheInBytes`) and automatic aggregation of `molecule.pwaPrecache` and `molecule.pwaRuntimeCaching` from installed `@molecule/*` packages so worker chunks and WebAssembly assets cache cleanly offline.

## 1.11.1

### Patch Changes

- Bind DOMPurify lazily with fail-closed SSR sanitization and listener cleanup in Quill, block backslash protocol-relative URLs in push-sw, and validate checkout redirect URLs across billing and pricing-page bindings.
- Support optional `suppressWhenFocused` on web-push payloads in `push-sw.js` and sanitize `notificationclick` target URLs against unsafe schemes.

## 1.11.0

### Minor Changes

- The build gives Tailwind every class the app's class-map calls return and stops at the line of a call whose value it cannot see.
  The build loads the Tailwind bond's theme without the list of every value a primitive can return, so the stylesheet holds no class the app never calls.
  `classMapCandidatesPlugin` is exported from `/class-map` for a config that builds its own plugin list.
  The app's `typescript` is a peer: the build reads the app's source with it.
  A declaration file (`.d.ts`) is left out of what Tailwind scans, so a class name that a type only mentions is not built into the stylesheet.
  The build reads what the app declares in those files, so a colour, a font family or a style a call passes in a variable reaches the stylesheet, and a style the app defines is a class of its own.

## 1.10.1

### Patch Changes

- Preserve the browser `Host` header (`changeOrigin: false`) on local `/api` and `/health` Vite proxy targets so cookie-authenticated writes match `Origin` vs `Host` after page reloads in development.

## 1.10.0

### Minor Changes

- An app with no unit tests yet passes a plain `vitest run`; a run that names files still fails when none of them match.

## 1.9.1

### Patch Changes

- Resolve dependencies of source packages linked from a separate npm workspace through that workspace's own install. Keep the configured framework and Molecule deduplication for those links.

## 1.9.0

### Minor Changes

- The framework vite config runs the vitest setup files each declared `@molecule/*` package names in its package.json (`molecule.vitestSetupFiles`); `@molecule/app-vue` names its event-timing setup, so a Vue app's component tests use it without listing it.

## 1.8.0

### Minor Changes

- The PWA is opt-in: the config builds the web manifest and service worker only when the app installs `vite-plugin-pwa`, now an optional peer.

## 1.7.0

### Minor Changes

- Adds the `/dist-sourcemap` entry: `moleculeDistWithoutSourcemap()` for a custom Vite config, without loading the PWA, React or Tailwind plugins.

## 1.6.0

### Minor Changes

- A test run loads one copy of each framework runtime, and `@molecule` dist files are served without sourcemaps that name unshipped sources.

## 1.5.0

### Minor Changes

- `@molecule/app-vite-config-default/framework` exports `createFrameworkViteConfig`, the same config for any UI framework's Vite plugins, and the service worker now precaches every script and stylesheet the first page load runs.

## 1.4.3

### Patch Changes

- An unimported client module that mlcl generated now gets a build note naming its hooks to import, instead of an offer to remove it.

## 1.4.2

### Patch Changes

- Inline the Workbox runtime to eliminate a network round trip during the first service worker install.
- Report source files that have no import or asset reference in the production Vite build.
- Exclude hidden tool metadata from unreached source diagnostics.

## 1.4.1

### Patch Changes

- Serve Apple launch images on demand so the service worker can install the offline shell sooner.

## 1.4.0

### Minor Changes

- Add `@molecule/app-vite-config-default/sveltekit`: builds a SvelteKit app into a static site with its service worker and web app manifest, and previews it like the deployed site.

## 1.3.2

### Patch Changes

- Register the production service worker independently of the app entry, keep registration idempotent, and leave server navigations on the network.

## 1.3.1

### Patch Changes

- Preserve ESM initialization order across Rolldown production chunks so shared React contexts initialize before use.

## 1.3.0

### Minor Changes

- Production builds fail with the file and line when app source names a root-relative image the build output does not contain.

## 1.2.3

### Patch Changes

- Resolves every installed `@molecule/*` package to one module identity, so a provider bonded during startup stays visible to imports that reach the same package through a different install path.

## 1.2.2

### Patch Changes

- 1fa47c2: Keep service-worker registration under the app's runtime registrar.

## 1.2.1

### Patch Changes

- Clarify public API usage and configuration.

## 1.2.0

### Minor Changes

- Builds now write release-notes.json and a build-time stamp so the update banner can summarize what a new version brings.

## 1.1.7

### Patch Changes

- 0f857ae: Peer dependency ranges now accept `vite` 8 and `@vitejs/plugin-react` 6, the versions this package is built and tested with.

## 1.1.6

### Patch Changes

- f58e283: Ship a lazy per-language `loader.js` entry with every companion locale bond, load companion bonds on demand instead of all at once, precache only the app shell, and let bundlers drop unused UI components.

## 1.1.5

### Patch Changes

- 12d164d: The dev server polls for file changes inside a sandbox, so edits are picked up after a watched folder is replaced.

## 1.1.4

### Patch Changes

- In a molecule sandbox the dev server now polls the app tree instead of watching filesystem inodes, so replacing a directory (a restore, a checkout, a tool that rewrites a tree) can no longer leave it serving pre-edit modules with no reload and no error in its log. `VITE_WATCH_POLLING=1|0` overrides the choice; a developer's machine is unchanged.

## 1.1.3

### Patch Changes

- 46a8938: `vite preview` proxies `/api`, `/health` and `/socket.io` like the dev server, so the production bundle can be tested locally.

## 1.1.2

### Patch Changes

- 41df247: Pins `react` and `react-dom` to the one copy the app resolves, adds `react-router-dom` to `dedupe`, and force-includes only optimize dependencies that are installed.

## 1.1.0

### Minor Changes

- 1951d41: Dev-server host protections are now environment-detected. Inside molecule preview containers (`/etc/mol` present, or `VITE_HOST` set) the config keeps the wide-open posture (`0.0.0.0`, `allowedHosts: true`, `fs.strict: false`) the IDE preview depends on. Everywhere else — a developer machine running `npm run dev` — it now defaults to `host: 'localhost'`, Vite's Host allowlist (localhost variants; extend via `VITE_ALLOWED_HOSTS=a,b`, disable with `*`), and Vite's strict `fs` confinement, closing the LAN-exposure / DNS-rebinding / `/@fs/` read triad the old defaults shipped.

## 1.0.3

### Patch Changes

- ddd13ed: Exclude the Playwright `e2e/` suite from vitest collection (`test.exclude`), so `npm test` in an app runs only its unit tests.

## 1.0.2

### Patch Changes

- Claim clients when the new service worker activates, so the "Update" prompt reliably reloads onto the new build once the worker takes control. Also remove the `/api/` runtime-caching rule, which broke on streaming (SSE) responses and cached authenticated API data.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

/**
 * `@molecule/app-vite-config-default` — drop-in Vite config factory.
 *
 * `createDefaultViteConfig({ APP_NAME, APP_DESCRIPTION, BRAND_COLOR })`
 * returns the canonical fleet vite config (react + tailwind + VitePWA,
 * molecule-package pre-bundle exclusion, /api + /health + /socket.io (ws)
 * proxy, push service worker). Per-app `vite.config.ts` shrinks from 105
 * lines to 5. Also exports `moleculePushServiceWorkerPlugin` /
 * `PUSH_SW_FILENAME` / `PUSH_SW_SOURCE` (the web-push half of the
 * generated service worker).
 *
 * Any other UI framework uses the same config through
 * `createFrameworkViteConfig(branding, { plugins })` from
 * `@molecule/app-vite-config-default/framework`: pass the framework's plugin and,
 * when the styling needs one, its build plugin (`[vue(), tailwindcss()]`). That entry
 * loads neither `@vitejs/plugin-react` nor `@tailwindcss/vite` (the package root does,
 * for `createDefaultViteConfig`). A SvelteKit app also passes `svelteKit` (its page and
 * site hooks), and `warmup` names the files the dev server transforms first.
 *
 * @example
 * ```ts
 * import { defineConfig } from 'vite'
 *
 * import { createDefaultViteConfig } from '@molecule/app-vite-config-default'
 *
 * // In a scaffolded app these come from './src/branding.js'.
 * const APP_NAME = 'Acme'
 * const APP_DESCRIPTION = 'Acme dashboard'
 * const BRAND_COLOR = '#6750a4'
 *
 * // The app's vite.config.ts wraps this exact call in `export default`.
 * const config = defineConfig(createDefaultViteConfig({ APP_NAME, APP_DESCRIPTION, BRAND_COLOR }))
 * ```
 *
 * @remarks
 * Production builds with VitePWA and `@molecule/app-pwa-default` bundle that
 * package's guarded registrar into the HTML entry. Existing startup calls to
 * the package are safe alongside it. The navigation fallback leaves the API,
 * health and realtime routes on the network.
 *
 * **`vite preview` proxies the API too.** `npm run build && npx vite preview` serves the
 * production bundle (`dist/`, port 4173) with the same `/api`, `/health` and `/socket.io`
 * routes as the dev server, so the e2e suite can run against the bundle that ships — a bug
 * that exists only in the production build shows there before a deploy.
 *
 * **Dev-server host exposure is environment-detected: molecule sandbox vs
 * standalone machine.** Inside a molecule preview container (`/etc/mol`
 * exists, or `VITE_HOST` is set) the dev server binds `0.0.0.0` with
 * `allowedHosts: true` and `fs.strict: false` — the IDE preview iframe on
 * the host must reach it by IP/internal hostname, and modules resolve
 * through workspace symlinks outside the project root. Everywhere else
 * (a developer's machine running `npm run dev`) those settings are the
 * LAN-exposure + DNS-rebinding + `/@fs/` file-read triad, so standalone
 * defaults are `host: 'localhost'`, Vite's Host allowlist (localhost
 * variants, extended via `VITE_ALLOWED_HOSTS=myapp.test,dev.lan`;
 * `VITE_ALLOWED_HOSTS=*` disables Host checking entirely), and Vite's
 * strict `fs` confinement. `VITE_HOST` overrides the bind address in both
 * modes.
 *
 * Env conventions the config reads: `VITE_PORT` (dev port, default 3000),
 * `VITE_HOST` (explicit bind address; also selects sandbox behavior),
 * `VITE_ALLOWED_HOSTS` (standalone Host-allowlist extension),
 * `VITE_API_PROXY_TARGET` (explicit upstream origin for Vite's dev and preview
 * proxies for `/api` or a custom prefix, `/health`, and `/socket.io`, for example
 * `http://localhost:4010` or `https://staging.example.com`; any path or trailing
 * slash is stripped to the origin; preferred when pointing local dev or preview
 * at a custom API port while keeping browser requests same-origin),
 * `VITE_API_URL` (browser API base URL, defaulting to `/api`; accepts a relative
 * prefix such as `/api` or `/v1`, or an absolute URL such as
 * `https://api.example.com/api` or `http://localhost:4010/api`, with trailing
 * slashes stripped; when set to an origin-only local loopback URL such as
 * `http://localhost:4010`, Vite derives the proxy target origin from it and keeps
 * the browser API base on `/api` so local requests stay same-origin and preserve
 * cookies and CSRF checks; when `VITE_API_PROXY_TARGET` is unset, Vite falls back
 * to the origin of an absolute `VITE_API_URL`, then `http://localhost:PORT` with
 * `PORT` defaulting to 4000; local loopback proxy targets keep `changeOrigin: false`
 * on API and health routes so cookie-authenticated writes match `Origin` and `Host`,
 * while external origins enable `changeOrigin: true`),
 * `VITE_CACHE_DIR` (per-app Vite cache dir; under workspace-symlinked node_modules
 * the default cache is shared machine-wide and corrupts under concurrent dev
 * servers), and `VITE_OPEN=false` or `BROWSER=none` to stop the dev server
 * auto-opening a browser tab (vite's `--open` flag takes no value; from
 * automation, use the env vars). `resolveApiBaseUrl` and `resolveViteApiConfig`
 * expose the same API-base and proxy-target resolution for app configs and tests.
 *
 * Every `@molecule/*` package is EXCLUDED from dependency pre-bundling
 * (bond state lives in module-level singletons; pre-bundling duplicates
 * them and silently breaks `bond()` wiring) — EXCEPT
 * `@molecule/app-locales-*` bonds, which are force-included because they
 * are pure data and unbundled they fan out into thousands of dev-server
 * module requests. `resolve.dedupe` lists every installed `@molecule/*`
 * package (one module identity per package, whichever install path an
 * importer reaches it through — two identities would mean two bond
 * registries and two query caches) plus `react`, `react-dom`,
 * `react-router` and `react-router-dom`; when a `@molecule/*-react`
 * package calls hooks from another peer library (zustand,
 * `@tanstack/react-query`, ...), that library must be added to dedupe too or
 * two module instances break its React context. A CJS dep that crashes
 * with "does not provide an export named 'default'" should be declared as
 * `"molecule": { "viteOptimizeInclude": ["<dep>"] }` in the package.json
 * of the `@molecule` package that OWNS the dep — this factory aggregates all
 * such declarations into `optimizeDeps.include` automatically.
 *
 * Pass optional `{ pwa: { precache, runtimeCaching, maximumFileSizeToCacheInBytes } }`
 * as a second argument to `createDefaultViteConfig` (or inside `createFrameworkViteConfig`)
 * to precache extra worker chunks or `.wasm` assets and add Workbox `runtimeCaching` rules.
 * Installed `@molecule/*` packages that ship dedicated workers or WebAssembly binaries
 * (such as `@molecule/app-local-database-sqlite-wasm` and `@molecule/app-local-blob-store-web`)
 * can also declare `"molecule": { "pwaPrecache": [...], "pwaRuntimeCaching": [...] }` in their
 * `package.json`, and this factory aggregates those rules automatically with zero app-side config.
 * For any other Vite overrides, extend the result with `mergeConfig(createDefaultViteConfig(branding), overrides)`.
 * The PWA build emits `push-sw.js` and importScripts it into the Workbox
 * generateSW worker so delivered web-push notifications actually display.
 * It also writes `release-notes.json` and stamps the build's commit time into
 * `index.html` (`releaseNotesPlugin` from `@molecule/app-version/build`), which the
 * update banner reads to say in one line what a waiting update brings. The
 * notes come from the app directory's conventional commits (`feat:`, `fix:`,
 * `perf:`), so a build outside a git checkout simply ships no summary.
 *
 * **Tailwind gets every class the app's class-map calls return.** Tailwind writes CSS only for
 * class names it finds written out, and `cm.sp('px', 4)` does not contain `px-4`. The config
 * reads the app's source, and the compiled `@molecule` packages it declares and those they depend
 * on, with the app's own `typescript` (a peer for that reason), and gives Tailwind the classes
 * their calls return. A call with a value the build cannot see (`cm.opacity(progress)`, a prop or
 * a state) stops the build at its line with what to write instead; a call whose value can only be
 * one of a known set (`cm.sp('p', level)`) stands for every value of that set. Because the build
 * knows the classes, the stylesheet is given `@molecule/app-ui-tailwind/theme.css` in place of
 * the `base.css` it imports: the same theme without the list of every value a primitive can
 * return, which holds classes an app may never call. The step runs when the app installs
 * `@molecule/app-ui-tailwind`, and does nothing in a test run.
 *
 * **Root-relative images must ship.** A production build fails with the original
 * source file and line when an app module names `/image.svg` (or png, jpg, jpeg,
 * gif, webp, avif, ico) but the output lacks that file. Put the file in `public/`
 * or import it from `src/`. Files emitted by other plugins count too. Proxied
 * routes, external URLs, comments and interpolated templates are excluded.
 * `rootRelativeAssetsPlugin()` exports the same build check for custom configs.
 * It also reports source files outside the production graph with their paths
 * and where to import or reference them. Test sources, declarations, configs
 * and public files are exempt. Prerender builds use the same plugin instance
 * for their client and server passes so files used by either pass count.
 *
 * **The PWA is opt-in.** `vite-plugin-pwa` is an optional peer: the config builds the web
 * manifest and service worker only when the app installs it, which it does with
 * `@molecule/app-pwa-default` (the worker registration, and what web push delivers through).
 * Without it the build has neither, and the app installs none of the worker's build tooling.
 *
 * **A custom config imports the plugins it needs from their own entries.** The package root
 * and `/framework` load `vite-plugin-pwa` when it is installed;
 * `@molecule/app-vite-config-default/assets` (`rootRelativeAssetsPlugin`),
 * `@molecule/app-vite-config-default/dist-sourcemap`
 * (`moleculeDistWithoutSourcemap`, which serves each `@molecule` package's JavaScript without
 * the sourcemaps that name source files the package does not ship) and
 * `@molecule/app-vite-config-default/class-map` (`classMapCandidatesPlugin`, placed before the
 * config's Tailwind plugin) load only Vite and Node.
 *
 * **A SvelteKit app deploys the same site.** `@molecule/app-vite-config-default/sveltekit`
 * finishes the static site `@sveltejs/adapter-static` writes to `dist/` (with
 * `fallback: 'index.html'`): `svelteKitStaticSite()` adds the web-manifest link, runs the
 * app's page and site steps, generates the service worker after the adapter, refuses a
 * site with no `index.html`, and makes `vite preview` answer from the site as the deployed
 * front does. `svelteKitPwaPlugins(VitePWA(options))` takes out the hooks SvelteKit never
 * calls, and `svelteKitPrecache()` precaches kit's shell files.
 *
 * The config also carries vitest's `test.exclude`, keeping the Playwright
 * suite under `e2e/` out of `npm test` (`vitest run`): Playwright specs are
 * `*.spec.ts`, which vitest's default include would otherwise collect and
 * fail. Put unit tests under `src/` and Playwright specs under `e2e/`
 * (`playwright.config.ts` → `testDir: './e2e'`); if you override
 * `test.exclude`, keep the `**\/e2e/**` entry. An app with no unit tests yet passes a plain
 * `npm test` ("No test files found"); a run that names files still fails when none match.
 *
 * **A framework binding's test setup runs without being listed.** Each `@molecule/*`
 * package the app's package.json declares can name the vitest setup files its component
 * tests need (`"molecule": { "vitestSetupFiles": [...] }` in its own package.json;
 * `@molecule/app-vue` names its event timing), and the config puts them in
 * `test.setupFiles`.
 *
 * @module
 */

export * from './config.js'
export * from './framework-config.js'
export * from './molecule-dist-sourcemap.js'
export * from './push-sw.js'
export * from './root-relative-assets.js'
export * from './sveltekit.js'

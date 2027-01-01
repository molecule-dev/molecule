/**
 * Font interfaces and provider system for molecule.dev.
 *
 * Registers a font per role (`sans`, `serif`, `mono`, `icon`) and applies it
 * app-wide: `setFont()` bonds the definition, sets the `--mol-font-{role}` CSS
 * variable, and loads local `@font-face` rules (plus icon `utilityCss`) via
 * Constructable Stylesheets (`document.adoptedStyleSheets`), avoiding runtime
 * inline `<style>` tags so strict production CSP (`style-src 'self'`) passes
 * with zero violations. Font bond packages (e.g. `@molecule/app-fonts-inter`,
 * `@molecule/app-fonts-newsreader`, `@molecule/app-fonts-jetbrains-mono`)
 * export a ready-made `FontDefinition` named `font`.
 *
 * **Before adding a font, check the font bonds: the fleet ships 28 packages.**
 * The providers under `@molecule/app-fonts-*` cover arimo, caveat, dm-mono,
 * dm-sans, dm-serif-display, eb-garamond, ibm-plex-mono, ibm-plex-sans, inter,
 * inter-tight, ionicons, jetbrains-mono, lato, lora, manrope, material-symbols,
 * merriweather, newsreader, noto-serif, playfair-display, plus-jakarta-sans,
 * public-sans, sora, source-sans-3, source-serif-4, space-grotesk, space-mono,
 * and system. **`source-sans-3` IS Source Sans Pro** (Adobe renamed the
 * typeface), so a stylesheet that asks for `'Source Sans Pro'` is served by
 * `@molecule/app-fonts-source-sans-3`. Do NOT `npm install` a webfont package
 * (`fontsource`, `typeface-*`, or a family npm package such as
 * `source-sans-pro`) for a family on this list: the bond is the font and wiring
 * it is one `setFont(font)` call, while an install in the sandbox re-resolves
 * the whole tree (~90 s) and nests `node_modules` at the workspace root, so a
 * relative path from the app directory misses it.
 *
 * @example
 * ```typescript
 * import { setFont } from '@molecule/app-fonts'
 * import { font as sans } from '@molecule/app-fonts-inter'
 * import { font as serif } from '@molecule/app-fonts-newsreader'
 * import { font as mono } from '@molecule/app-fonts-jetbrains-mono'
 *
 * // Register multiple font families (one per role) at app startup before first paint.
 * // Each role sets its own --mol-font-{role} CSS variable and registers its local
 * // @font-face rules via document.adoptedStyleSheets (strict-CSP-safe, no inline
 * // <style> tags) without clobbering other roles or needing manual @font-face CSS.
 * setFont(sans)
 * setFont(serif)
 * setFont(mono)
 * ```
 *
 * @remarks
 * - **ALL fonts are local: NEVER load one from a CDN.** Every provider bond here
 *   (`@molecule/app-fonts-inter`, `-newsreader`, `-jetbrains-mono`,
 *   `-material-symbols`, and the display/serif faces) is `source: 'local'` and
 *   self-hosts its font files. Do NOT add a Google Fonts
 *   `<link href="https://fonts.googleapis.com...">`, an
 *   `@import url(https://fonts.gstatic...)`, or a `next/font/google` import:
 *   external fonts fail in the sandbox (egress is blocked), leak the visitor's
 *   IP, and add render-blocking round-trips (cross-site CDN caching died with
 *   browser cache partitioning ~2020). If an imported app loads fonts from a
 *   CDN, localize them: swap to one of these packages, or bundle the file plus
 *   a local `@font-face`.
 * - **Strict CSP compatibility (`style-src 'self'`):** local fonts register
 *   `@font-face` (and icon `utilityCss`) via Constructable Stylesheets
 *   (`document.adoptedStyleSheets`) rather than appending runtime inline
 *   `<style>` tags, so strict production Content Security Policies never need
 *   `'unsafe-inline'` on `style-src`. If an older runtime lacks
 *   `adoptedStyleSheets`, text fonts fall back to the CSS Font Loading API
 *   (`new FontFace()` + `document.fonts.add()`), and the final `<style>`
 *   fallback automatically applies `options.nonce` or a page `csp-nonce` meta
 *   tag when present.
 * - **Multiple font families:** call `setFont(font)` once per distinct role
 *   (`sans`, `serif`, `mono`, `icon`). Each role bonds independently under
 *   `--mol-font-{role}` and its own adopted stylesheet without clobbering
 *   other roles. Do not write duplicate manual `@font-face` rules in CSS for a
 *   bonded font package; consume it through `var(--mol-font-sans)`,
 *   `var(--mol-font-serif)`, or `var(--mol-font-mono)` instead.
 * - **Consume fonts through the CSS variable (`var(--mol-font-sans)` etc.), never a
 *   hardcoded `font-family`:** the variable is the swap point; hardcoding defeats
 *   the bond. The app's theme/ClassMap layer normally references it already.
 * - **Local-source fonts load from `<basePath>fonts/<file>` unless the face's
 *   `file` is already a URL.** A `file` starting with `/`, `//`, `http`, or
 *   `data:` is used as-is (that is what a bundler's asset import produces, e.g.
 *   `import woff2 from '@molecule/app-fonts-ionicons/fonts/ionicons.woff2?url'`),
 *   so an app that cannot copy files into `public/` can still bond a font
 *   package. Every local font provider package ships a `./fonts/*` export for
 *   exactly that import. Any other `file` is a filename that must be served at
 *   `<basePath>fonts/` (copy the bond's `fonts/` into the app's
 *   `public/fonts/`) or every face silently 404s and the fallback stack renders
 *   instead. CDN sources inject `<link>` tags (with deduplicated preconnect origins).
 * - A local face can declare `format: 'woff2'` and a CSS `unicodeRange`. Give
 *   the Latin subset and its full-font fallback the same weight and style,
 *   with separate ranges, so the browser only fetches the files its text needs.
 * - **A site served under a sub-path (Vite `base: '/blog/'`, `BASE_PATH`) MUST pass
 *   the base: `setFont(font, { basePath: import.meta.env.BASE_URL })`.** Its
 *   `public/fonts/` is at `/blog/fonts/`, so a root-absolute `/fonts/...` 404s on
 *   every page (and an e2e console guard fails every test on that 404). Without
 *   the option `setFont()` falls back to the document's `<base href>`, then
 *   `import.meta.env.BASE_URL` where the bundler defines it, then `/`; passing
 *   it is what makes the path certain in both dev and the built site.
 * - Call `setFont()` at startup, before first paint, to avoid a font flash; calling
 *   again for the same role replaces the font and its registered stylesheet idempotently.
 * - `getFontConfig()` always returns a complete config: roles never explicitly set
 *   fall back to system stacks (`systemSans`/`systemSerif`/`systemMono`).
 * - **Icon fonts (role `icon`, e.g. `@molecule/app-fonts-material-symbols`) are
 *   local like any other font:** never load them from a CDN. They carry a
 *   `utilityCss` string (the `.material-symbols-outlined` class) that `setFont()`
 *   injects with the `@font-face`, so the icon glyphs work fully offline. NEVER
 *   add a `<link href="https://fonts.googleapis.com/...Material+Symbols...">`:
 *   it fails in the sandbox (blocked egress) and leaks the visitor's IP.
 * - DOM injection is skipped outside the browser, so `setFont()` is SSR-safe.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
export * from './utilities.js'

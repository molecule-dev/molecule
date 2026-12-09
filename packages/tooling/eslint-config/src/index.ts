/**
 * The ESLint flat config every Molecule workspace runs, as one package.
 *
 * A workspace's `eslint.config.js` passes its own URL, so the config reads that workspace's
 * `package.json` (and `migrations/`) and switches its rules on from what it declares: React's
 * hook rules where React is a dependency, the query-cache rules where
 * `@molecule/app-query-react` is, the Vue and Svelte component rules where their ESLint
 * plugins are devDependencies, and the resource-table rule from the resource packages and
 * migrations it has. Every rule's plugin is this package's own dependency, so the workspace
 * declares one lint package and `eslint`.
 *
 * `molecule-local/no-raw-class-names` is decided by what the workspace builds: the config reads
 * the workspace's own Tailwind build once (the stylesheet that imports Tailwind, so about 60 ms
 * for an app) and the rule reports the class names that build turns into CSS, leaving the app's
 * own class names alone. A workspace with no Tailwind has nothing to couple to and gets the rule
 * off; one on Tailwind 3 or NativeWind, which cannot be read, gets it reporting every class name.
 * A stylesheet Tailwind cannot build fails the config, so a lint never passes blind.
 *
 * @example
 * ```js
 * // eslint.config.js
 * import { moleculeEslintConfig } from '@molecule/eslint-config'
 *
 * export default await moleculeEslintConfig(import.meta.url)
 * ```
 *
 * @example
 * ```js
 * // A project's own rules go after the shared ones.
 * import { moleculeEslintConfig } from '@molecule/eslint-config'
 *
 * export default [
 *   ...(await moleculeEslintConfig(import.meta.url)),
 *   { rules: { 'no-console': 'error' } },
 * ]
 * ```
 *
 * @example
 * ```js
 * // Another config that wants only the rules: register the plugin under its usual name.
 * import { moleculeLocalPlugin } from '@molecule/eslint-config'
 *
 * export default [
 *   {
 *     plugins: { 'molecule-local': moleculeLocalPlugin },
 *     rules: { 'molecule-local/require-catch-binding': 'error' },
 *   },
 * ]
 * ```
 *
 * @module
 */

export * from './config.mjs'
export * from './plugin.mjs'

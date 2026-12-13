import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { UserConfig } from 'vite'

import {
  createFrameworkViteConfig,
  type DefaultViteConfigBranding,
  type FrameworkViteConfigPwaOptions,
  type FrameworkViteConfigRegisterPwaOptions,
} from './framework-config.js'
import type { PushServiceWorkerOptions } from './push-sw.js'

/** Optional overrides accepted by {@link createDefaultViteConfig}. */
export interface DefaultViteConfigOptions {
  /**
   * Extra service-worker precache patterns, runtime caching rules, strategy,
   * Workbox/injectManifest/manifest overrides, or `false` to disable VitePWA.
   */
  pwa?: false | FrameworkViteConfigPwaOptions
  /**
   * Controls automatic injection of `registerPWA()` from `@molecule/app-pwa-default`.
   * Pass `false` to register manually or `{ summary?, fontFamily? }` to configure it.
   */
  registerPwa?: boolean | FrameworkViteConfigRegisterPwaOptions
  /**
   * Controls emission and Workbox `importScripts` inclusion of `push-sw.js`.
   * Pass `false` to disable or `{ suppressWhenFocused: true }` to message focused windows instead.
   */
  pushHandler?: boolean | PushServiceWorkerOptions
  /**
   * Whether to emit `release-notes.json` via `releaseNotesPlugin()`.
   * Set `false` to omit commit summaries from the built bundle.
   */
  releaseNotes?: boolean
}

/**
 * Returns the canonical Vite config for a React app styled with Tailwind:
 * {@link createFrameworkViteConfig} with `react()` and `tailwindcss()`. Every
 * flagship app uses it. A per-app vite.config.ts is:
 *
 * ```ts
 * import { defineConfig } from 'vite'
 * import { createDefaultViteConfig } from '@molecule/app-vite-config-default'
 * import { APP_DESCRIPTION, APP_NAME, BRAND_COLOR } from './src/branding.js'
 *
 * export default defineConfig(createDefaultViteConfig({ APP_NAME, APP_DESCRIPTION, BRAND_COLOR }))
 * ```
 *
 * Any other framework imports {@link createFrameworkViteConfig} from
 * `@molecule/app-vite-config-default/framework`, which loads neither plugin.
 *
 * @param branding - The PWA manifest's name, description and theme color.
 * @param options - Optional PWA, push-handler, registration, and release-notes settings.
 * @returns The config.
 */
export function createDefaultViteConfig(
  branding: DefaultViteConfigBranding,
  options?: DefaultViteConfigOptions,
): UserConfig {
  return createFrameworkViteConfig(branding, {
    plugins: [react(), tailwindcss()],
    ...(options?.pwa !== undefined ? { pwa: options.pwa } : {}),
    ...(options?.registerPwa !== undefined ? { registerPwa: options.registerPwa } : {}),
    ...(options?.pushHandler !== undefined ? { pushHandler: options.pushHandler } : {}),
    ...(options?.releaseNotes !== undefined ? { releaseNotes: options.releaseNotes } : {}),
  })
}

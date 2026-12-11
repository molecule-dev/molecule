/**
 * Capacitor native share sheet provider implementation for `@molecule/app-share`.
 *
 * Uses `@capacitor/share` on iOS/Android with transparent Web Share API fallback
 * on browsers.
 *
 * @module
 */

import type {
  ShareCapabilities,
  ShareContent,
  ShareFile,
  ShareOptions,
  ShareProvider,
  ShareResult,
} from '@molecule/app-share'

import type { CapacitorShareConfig, CapacitorSharePlugin } from './types.js'

const SHARE_PACKAGE = '@capacitor/share'

/**
 * Detects whether a share rejection represents user dismissal rather than an error.
 *
 * @param error - Thrown error from Capacitor Share or Web Share API.
 * @returns `true` if the user cancelled the share sheet.
 */
function isCancelError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return name === 'AbortError' || /cancel/i.test(message)
}

/**
 * Creates a Capacitor share provider implementing `@molecule/app-share`.
 *
 * @param config - Optional plugin override.
 * @returns A `ShareProvider` backed by `@capacitor/share` with Web Share fallback.
 */
export function createCapacitorShareProvider(config: CapacitorShareConfig = {}): ShareProvider {
  const loadOptionalPlugin = async (): Promise<CapacitorSharePlugin | undefined> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(SHARE_PACKAGE)) as { Share?: CapacitorSharePlugin }
      return mod.Share
    } catch (_error) {
      // @capacitor/share is an optional peer; fall back to navigator.share on web.
      return undefined
    }
  }

  const provider: ShareProvider = {
    async share(options: ShareOptions): Promise<ShareResult> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        try {
          const result = await plugin.share({
            title: options.title,
            text: options.text,
            url: options.url,
            files: options.files?.map((f) => f.path),
            dialogTitle: options.dialogTitle,
          })
          return { completed: true, activityType: result?.activityType }
        } catch (error) {
          if (isCancelError(error)) {
            return { completed: false }
          }
          return {
            completed: false,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }

      const nav = globalThis.navigator as
        | { share?: (data: { title?: string; text?: string; url?: string }) => Promise<void> }
        | undefined
      if (typeof nav?.share === 'function') {
        try {
          await nav.share({ title: options.title, text: options.text, url: options.url })
          return { completed: true }
        } catch (error) {
          if (isCancelError(error)) return { completed: false }
          return {
            completed: false,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }

      return { completed: false, error: 'Share API is not supported on this platform.' }
    },

    async shareText(text: string, title?: string): Promise<ShareResult> {
      return provider.share({ text, title })
    },

    async shareUrl(url: string, title?: string): Promise<ShareResult> {
      return provider.share({ url, title })
    },

    async shareFiles(files: ShareFile[], options?: ShareContent): Promise<ShareResult> {
      return provider.share({ ...options, files })
    },

    async canShare(): Promise<boolean> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        const result = await plugin.canShare()
        return result.value === true
      }
      const nav = globalThis.navigator as { share?: unknown } | undefined
      return typeof nav?.share === 'function'
    },

    async canShareContent(options: ShareOptions): Promise<boolean> {
      const supported = await provider.canShare()
      if (!supported) return false
      const hasContent = Boolean(
        options.title || options.text || options.url || (options.files && options.files.length > 0),
      )
      return hasContent
    },

    async getCapabilities(): Promise<ShareCapabilities> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        const supported = (await plugin.canShare()).value === true
        return {
          supported,
          fileSharing: supported,
          multipleFiles: supported,
        }
      }
      const supported = await provider.canShare()
      return {
        supported,
        fileSharing: false,
        multipleFiles: false,
      }
    },
  }

  return provider
}

/** Default Capacitor share provider. */
export const provider: ShareProvider = createCapacitorShareProvider()

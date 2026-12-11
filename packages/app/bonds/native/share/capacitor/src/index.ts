/**
 * Capacitor native share sheet provider for `@molecule/app-share`.
 *
 * Bridges `@capacitor/share` (iOS `UIActivityViewController` and Android
 * `ACTION_SEND` chooser) into Molecule's `ShareProvider` interface with Web
 * Share API fallback.
 *
 * @example
 * ```typescript
 * import { setProvider, shareUrl } from '@molecule/app-share'
 * import { provider } from '@molecule/app-share-capacitor'
 *
 * setProvider(provider)
 * await shareUrl('https://molecule.dev', 'Molecule')
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'

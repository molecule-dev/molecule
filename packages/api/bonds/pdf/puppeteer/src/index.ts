/**
 * Puppeteer PDF provider for molecule.dev.
 *
 * High-fidelity HTML-to-PDF rendering powered by headless Chrome via Puppeteer,
 * with PDF manipulation (merge, watermark, metadata) via pdf-lib and selected
 * page rasterization via PDF.js.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-pdf'
 * import { provider } from '@molecule/api-pdf-puppeteer'
 *
 * setProvider(provider)
 * ```
 *
 * @remarks
 * - **A rendered document loads public addresses only.** Every image,
 *   stylesheet, font or script the document names is let through only when
 *   the target is, or resolves to, a public address, so a value a person
 *   typed cannot make this machine read inside your network. To load assets
 *   from inside your own network, create the provider with
 *   `allowPrivateNetworks: true`. A browser also opens connections that are
 *   not requests (a WebSocket, a speculative preconnect), which this guard
 *   does not see: for a document you do not trust, use the hosted provider
 *   (`@molecule/api-pdf-molecule`) or your own network isolation.
 * - `fromTemplate` escapes the values it interpolates. `fromHTML` takes the
 *   markup as given, so escape any value a person typed into it yourself.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

/**
 * Shared viewport, geometry and editing policy for canvas features.
 *
 * @module
 * @example
 * ```ts
 * import { screenToCanvas, zoomViewport } from '@molecule/app-canvas-logic'
 *
 * const camera = { x: 40, y: -20, zoom: 2 }
 * const fingertip = { x: 100, y: 100 }
 * const inkPosition = screenToCanvas(fingertip, camera)
 * const nextCamera = zoomViewport(camera, 1.1, fingertip)
 * ```
 */

export * from './geometry.js'
export * from './interaction.js'
export * from './node-interaction.js'
export * from './surface-input.js'
export * from './types.js'
export * from './viewport.js'

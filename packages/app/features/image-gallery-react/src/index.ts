/**
 * React image gallery.
 *
 * Exports `<ImageGallery>` — main image + thumbnail grid with controlled-optional
 * selection and "+N" overflow summarisation.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 * import { ImageGallery } from '@molecule/app-image-gallery-react'
 *
 * const images = [
 *   'https://example.com/photo-1.jpg',
 *   'https://example.com/photo-2.jpg',
 *   'https://example.com/photo-3.jpg',
 * ]
 *
 * export function Example() {
 *   const [activeIdx, setActiveIdx] = useState(0)
 *   return (
 *     <>
 *       <ImageGallery images={images} maxThumbnails={4} />
 *       <ImageGallery images={images} selectedIndex={activeIdx} onSelect={setActiveIdx} />
 *     </>
 *   )
 * }
 * ```
 *
 * @remarks
 * - Renders `null` when `images` is empty — no empty-state UI.
 * - `maxThumbnails` doubles as the thumbnail grid's column count. Any value is
 *   safe: it is snapped to the nearest column count the ClassMap grid actually
 *   supports (1-6 or 12), so a real `grid-cols-*` class is always emitted and
 *   extra thumbnails wrap onto additional rows instead of collapsing.
 * - Default alt text falls back through i18n to "Image N"
 *   (`imageGallery.alt.fallback`, English `defaultValue`) — pass `alts` with
 *   per-image strings in apps that know them.
 * - `getClassMap()` requires a bonded ClassMap (e.g.
 *   `@molecule/app-ui-tailwind`).
 *
 * @module
 */

export * from './ImageGallery.js'

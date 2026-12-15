/**
 * `@molecule/app-image-gallery-editor-react` — hero drop zone + side grid of
 * thumbnail slots. Click an empty slot or the drop zone to upload, or drop
 * image files on the drop zone to fill the empty slots in order; click a
 * filled slot to remove (confirmed via the shared `ConfirmDialog` from
 * `@molecule/app-ui-react`). The drop zone and every slot are keyboard
 * buttons: Enter and Space do what a click does.
 *
 * Stateless about persistence — the consumer owns the slot array and handles
 * uploads via `onPickFiles`. The editor owns the lifetime of default local previews.
 * The default picker stays available with an empty gallery. Supply `slots` to keep the picker
 * and thumbnail grid alongside custom children, or compose your own gallery
 * with `ImageGalleryEditorHeader`, `ImageGalleryEditorCounter`, `ImageGalleryEditorDropZoneTitle`,
 * `ImageGalleryEditorDropZoneHint` and `ImageGalleryEditorStatus`. Children follow any built-in content.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 * import type { PickedFile } from '@molecule/app-filesystem'
 * import { ImageGalleryEditor } from '@molecule/app-image-gallery-editor-react'
 *
 * function GalleryEditor({
 *   uploadImages,
 * }: { uploadImages: (files: readonly PickedFile[]) => Promise<(string | null)[]> }) {
 *   const [slots, setSlots] = useState<(string | null)[]>(Array(4).fill(null))
 *   return (
 *     <ImageGalleryEditor
 *       slots={slots}
 *       onChange={setSlots}
 *       onPickFiles={uploadImages}
 *       header={<h3>Image Gallery</h3>}
 *       counter={`${slots.filter(Boolean).length} / 24 Photos`}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * - Styling is 100% ClassMap (`getClassMap()` / `cm.*`) — the editor renders
 *   correctly out of the box under any bonded styling library and needs NO
 *   per-app Tailwind `@source` scan of this package. (It previously hardcoded
 *   raw Tailwind + Material-3 utility classes that no scaffold `@source`-scans,
 *   so even the `hidden` file input never generated a rule and rendered
 *   visible; the file input is now hidden with an inline `display:none`.) The
 *   few `style={...}` values (grid-column span, aspect ratio, corner radius,
 *   the dashed drop-zone border, `object-fit`, dim opacity, `display:none`)
 *   are the documented ClassMap-can't-express cases and use real theme tokens.
 * - Icons are real SVG glyphs from `@molecule/app-ui-react`'s `<Icon>`
 *   (`upload`, `trash`, and the `emptySlotIcon` — a typed `IconName`) — NO
 *   Material Symbols font to load. Requires a bonded `@molecule/app-icons` set.
 * - The filled-slot delete affordance is always visible (touch-friendly)
 *   rather than hover-revealed.
 * - Its text (the drop-zone heading and hint, the remove confirmation, the
 *   slots' accessible names) flows through `t()` with English `defaultValue`
 *   fallbacks under the `imageGalleryEditor.*` keys, so the
 *   `@molecule/app-locales-image-gallery-editor` companion bond (or the host
 *   app's own locale) translates it. `dropZoneTitle`, `dropZoneHint` and
 *   `confirmRemoveMessage` override it per instance.
 * - The device entry describes selecting a file in the picker. Browsers also
 *   display drop instructions.
 * - A drop that carries a file other than an image is refused, as the picker
 *   (`accept="image/*"`) would refuse it.
 * - `onPickFiles` receives portable files. Use `file.appendTo(formData, field)`
 *   to upload each image and return the persisted URL, or null for an empty slot.
 * - `getClassMap()` requires a bonded ClassMap for the layout primitives.
 *
 * @module
 */

export type {
  ImageGalleryEditorCounterProps,
  ImageGalleryEditorDropZoneHintProps,
  ImageGalleryEditorDropZoneTitleProps,
  ImageGalleryEditorHeaderProps,
  ImageGalleryEditorStatusProps,
} from './ImageGalleryEditor.js'
export { ImageGalleryEditor, type ImageGalleryEditorProps } from './ImageGalleryEditor.js'
export * from './regions.js'

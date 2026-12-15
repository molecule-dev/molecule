/**
 * Types of `@molecule/app-image-gallery-editor-angular` — the Angular
 * counterpart of `@molecule/app-image-gallery-editor-react`, same props and
 * DOM.
 *
 * @module
 */

import type { PickedFile } from '@molecule/app-filesystem'
import type { IconName } from '@molecule/app-icons'

/**
 * Props accepted by {@link ImageGalleryEditor} — the same props
 * `@molecule/app-image-gallery-editor-react` accepts. Node props (`header`,
 * `counter`, `dropZoneTitle`, `dropZoneHint`, `statusMessage`) are projected
 * content in Angular (an input cannot carry a node), so they are typed
 * `unknown`: pass them in the host template, not as values.
 */
export interface ImageGalleryEditorProps {
  /** Content to render directly inside the gallery, after any supplied editor. */
  children?: unknown
  /** Additional classes on the gallery section. */
  className?: string
  /** Ordered slots, `null` for empty. Length determines slot count. */
  slots?: (string | null)[]
  /** Called with the next slots array when a slot is filled or removed. */
  onChange?: (slots: (string | null)[]) => void
  /** Returns URLs for the ordered selection. Defaults to local previews owned by the editor. */
  onPickFiles?: (files: readonly PickedFile[]) => Promise<(string | null)[]> | (string | null)[]
  /** The highest slot index a drop may fill (default 24). */
  maxImages?: number
  /** Header heading + subtitle slot, projected as `[slot=header]` content. */
  header?: unknown
  /** Photo-counter label, projected as `[slot=counter]` content. */
  counter?: unknown
  /** Drop-zone heading, projected as `[slot=dropZoneTitle]` content. */
  dropZoneTitle?: unknown
  /** Drop-zone hint, projected as `[slot=dropZoneHint]` content. */
  dropZoneHint?: unknown
  /** Remove-confirmation message. Defaults through i18n (English "Remove this image?"). */
  confirmRemoveMessage?: string
  /** Status line, projected as `[slot=statusMessage]` content. */
  statusMessage?: unknown
  /**
   * Glyph rendered in empty slots — a typed {@link IconName} from the bonded
   * `@molecule/app-icons` set (an unknown name is a type error, not a blank).
   */
  emptySlotIcon?: IconName
}

/** Props for the heading and photo counter row. */
export interface ImageGalleryEditorHeaderProps {
  /** Content of the heading and photo counter row. */
  children?: unknown
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string
}

/** Props for the photo count. */
export interface ImageGalleryEditorCounterProps {
  /** Content of the photo count. */
  children?: unknown
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string
}

/** Props for the drop zone heading. */
export interface ImageGalleryEditorDropZoneTitleProps {
  /** Content of the drop zone heading. */
  children?: unknown
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string
}

/** Props for the drop zone instructions. */
export interface ImageGalleryEditorDropZoneHintProps {
  /** Content of the drop zone instructions. */
  children?: unknown
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string
}

/** Props for the gallery status message. */
export interface ImageGalleryEditorStatusProps {
  /** Content of the gallery status message. */
  children?: unknown
  /** Additional classes on the region. */
  className?: string
  /** Optional automation id. */
  dataMolId?: string
}

/**
 * Types for the Solid editor layout.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link EditorLayout} component. */
export interface EditorLayoutProps {
  /** Sticky top bar — typically title + save/publish buttons + status indicator. */
  topBar?: JSX.Element
  /** Main editing canvas (wysiwyg, drawable area, form, code editor). */
  canvas?: JSX.Element
  /** Optional right-side settings / metadata panel. */
  sidePanel?: JSX.Element
  /** Side-panel position — defaults to `'right'`. */
  sidePanelPosition?: 'left' | 'right'
  /** Whether the side panel is currently visible. */
  sidePanelOpen?: boolean
  /** Composable children (e.g. `<EditorLayoutTopBar>`, `<EditorLayoutBody>`, or custom content). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EditorLayoutTopBar} component. */
export interface EditorLayoutTopBarProps {
  /** Top bar content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EditorLayoutBody} component. */
export interface EditorLayoutBodyProps {
  /** Main body row content (typically `<EditorLayoutCanvas>` and optional `<EditorLayoutSidePanel>`). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EditorLayoutCanvas} component. */
export interface EditorLayoutCanvasProps {
  /** Main editing canvas content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link EditorLayoutSidePanel} component. */
export interface EditorLayoutSidePanelProps {
  /** Side panel content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Vue renderable content for the IDE's shared panel contracts.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

import type * as Panels from '@molecule/app-ide-panel-logic'

interface CompositionProps {
  /** Additional content supplied through the default slot or as a prop. */
  children?: VNodeChild
  /** Extra classes on the component root. */
  className?: string
}

/** Props for the command palette. */
export type CommandPaletteProps = Panels.CommandPaletteProps & CompositionProps
/** Props for the preview device selector. */
export type DeviceFrameSelectorProps = Panels.DeviceFrameSelectorProps & CompositionProps
/** Props for the editor panel. */
export type EditorPanelProps = Panels.EditorPanelProps & CompositionProps
/** Props for the file explorer. */
export type FileExplorerProps = Panels.FileExplorerProps & CompositionProps
/** Props for the keyboard shortcuts panel. */
export type KeyboardShortcutsPanelProps = Panels.KeyboardShortcutsPanelProps & CompositionProps
/** Props for the quick-open file picker. */
export type QuickOpenProps = Panels.QuickOpenProps & CompositionProps
/** Props for the panel resize handle. */
export type ResizeHandleProps = Panels.ResizeHandleProps & CompositionProps
/** Props for the search panel. */
export type SearchPanelProps = Panels.SearchPanelProps & CompositionProps
/** Props for the editor tab bar. */
export type TabBarProps = Panels.TabBarProps & CompositionProps
/** Props for the tool-call card. */
export type ToolCallCardProps = Panels.ToolCallCardProps & CompositionProps

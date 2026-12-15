/**
 * Framework-specific content for the shared IDE panel contracts.
 * @module
 */
import type { JSX } from 'solid-js'

import type * as PanelLogic from '@molecule/app-ide-panel-logic'

interface PanelContent {
  children?: JSX.Element
  className?: string
}

/** CommandPalette configuration and content. */
export type CommandPaletteProps = PanelLogic.CommandPaletteProps & PanelContent

/** DeviceFrameSelector configuration and content. */
export type DeviceFrameSelectorProps = PanelLogic.DeviceFrameSelectorProps & PanelContent

/** EditorPanel configuration and content. */
export type EditorPanelProps = PanelLogic.EditorPanelProps & PanelContent

/** FileExplorer configuration and content. */
export type FileExplorerProps = PanelLogic.FileExplorerProps & PanelContent

/** KeyboardShortcutsPanel configuration and content. */
export type KeyboardShortcutsPanelProps = PanelLogic.KeyboardShortcutsPanelProps & PanelContent

/** QuickOpen configuration and content. */
export type QuickOpenProps = PanelLogic.QuickOpenProps & PanelContent

/** ResizeHandle configuration and content. */
export type ResizeHandleProps = PanelLogic.ResizeHandleProps & PanelContent

/** SearchPanel configuration and content. */
export type SearchPanelProps = PanelLogic.SearchPanelProps & PanelContent

/** TabBar configuration and content. */
export type TabBarProps = PanelLogic.TabBarProps & PanelContent

/** ToolCallCard configuration and content. */
export type ToolCallCardProps = PanelLogic.ToolCallCardProps & PanelContent

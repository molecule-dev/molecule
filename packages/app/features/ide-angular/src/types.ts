/**
 * Angular content projection for the shared IDE panel contracts.
 *
 * @module
 */
import type * as Panel from '@molecule/app-ide-panel-logic'

/** A panel accepts custom content and classes on its rendered root. */
type ProjectedProps<T> = T & { children?: unknown; className?: string }

/** Props for the Angular CommandPalette component. */
export type CommandPaletteProps = ProjectedProps<Panel.CommandPaletteProps>

/** Props for the Angular DeviceFrameSelector component. */
export type DeviceFrameSelectorProps = ProjectedProps<Panel.DeviceFrameSelectorProps>

/** Props for the Angular EditorPanel component. */
export type EditorPanelProps = ProjectedProps<Panel.EditorPanelProps>

/** Props for the Angular FileExplorer component. */
export type FileExplorerProps = ProjectedProps<Panel.FileExplorerProps>

/** Props for the Angular KeyboardShortcutsPanel component. */
export type KeyboardShortcutsPanelProps = ProjectedProps<Panel.KeyboardShortcutsPanelProps>

/** Props for the Angular QuickOpen component. */
export type QuickOpenProps = ProjectedProps<Panel.QuickOpenProps>

/** Props for the Angular ResizeHandle component. */
export type ResizeHandleProps = ProjectedProps<Panel.ResizeHandleProps>

/** Props for the Angular SearchPanel component. */
export type SearchPanelProps = ProjectedProps<Panel.SearchPanelProps>

/** Props for the Angular TabBar component. */
export type TabBarProps = ProjectedProps<Panel.TabBarProps>

/** Props for the Angular ToolCallCard component. */
export type ToolCallCardProps = ProjectedProps<Panel.ToolCallCardProps>

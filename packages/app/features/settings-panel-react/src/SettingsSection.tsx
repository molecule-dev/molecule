import type { JSX, ReactNode } from 'react'

import { SettingsSectionFrame } from './sectionFrame.js'

/** Shared visual & collapsible props supported by every settings section. */
export interface SettingsSectionCollapsibleProps {
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain'
  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  collapsible?: boolean
  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  defaultOpen?: boolean
  /** Controlled expanded state when `collapsible` is `true`. */
  open?: boolean
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
}

/** Props for {@link SettingsSection}. */
export interface SettingsSectionProps extends SettingsSectionCollapsibleProps {
  /** Optional section heading. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional descriptive text below the heading. */
  description?: string
  /** The custom settings controls and content. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
  /** Identifies the section for automation. */
  dataMolId?: string
}

/**
 * Displays a visually distinct settings section (bordered rounded card by default)
 * with optional expand/collapse behavior and a collapsed summary line.
 *
 * @param props - Optional heading, description, collapsible state, content and styling.
 * @returns The settings section.
 */
export function SettingsSection({
  title,
  headingId,
  description,
  children,
  className,
  dataMolId,
  variant = 'card',
  collapsible = false,
  defaultOpen = true,
  open,
  onOpenChange,
  summary,
}: SettingsSectionProps = {}): JSX.Element {
  return (
    <SettingsSectionFrame
      title={title}
      headingId={headingId}
      description={description}
      className={className}
      dataMolId={dataMolId}
      variant={variant}
      collapsible={collapsible}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      summary={summary}
    >
      {children}
    </SettingsSectionFrame>
  )
}

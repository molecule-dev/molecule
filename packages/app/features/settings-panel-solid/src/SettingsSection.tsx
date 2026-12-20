/**
 * A visually distinct settings section with optional expand/collapse behavior.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import { SettingsSectionFrame } from './sectionFrame.jsx'
import type { SettingsSectionCollapsibleProps, SettingsSectionProps } from './types.js'

export type { SettingsSectionCollapsibleProps, SettingsSectionProps }

/**
 * Displays a visually distinct settings section (bordered rounded card by default)
 * with optional expand/collapse behavior and a collapsed summary line.
 *
 * @param props - Optional heading, description, collapsible state, content and styling.
 * @returns The settings section.
 */
export function SettingsSection(props: SettingsSectionProps = {}): JSX.Element {
  return (
    <SettingsSectionFrame
      title={props.title}
      headingId={props.headingId}
      description={props.description}
      className={props.className}
      dataMolId={props.dataMolId}
      variant={props.variant}
      collapsible={props.collapsible}
      defaultOpen={props.defaultOpen}
      open={props.open}
      onOpenChange={props.onOpenChange}
      summary={props.summary}
    >
      {props.children}
    </SettingsSectionFrame>
  )
}

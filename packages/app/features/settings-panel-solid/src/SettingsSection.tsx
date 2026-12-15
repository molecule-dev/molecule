/**
 * A heading, description and content for a custom settings section.
 *
 * @module
 */

import { type JSX, Show } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type { SettingsSectionProps } from './types.js'

/**
 * Renders a custom settings section with optional heading and description.
 *
 * @param props - Component props.
 * @returns The custom settings section.
 */
export function SettingsSection(props: SettingsSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  return (
    <section class={cm.cn(cm.sp('mb', 4), props.className)} data-mol-id={props.dataMolId}>
      <Show when={props.title}>
        <h3 class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>{props.title}</h3>
      </Show>
      <Show when={props.description}>
        <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>{props.description}</p>
      </Show>
      {props.children}
    </section>
  )
}

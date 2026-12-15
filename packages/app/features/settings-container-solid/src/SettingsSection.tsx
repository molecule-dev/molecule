/**
 * Solid Card-wrapped settings section: heading, optional description, body and
 * optional footer action row.
 *
 * Solid counterpart of `@molecule/app-settings-container-react`'s
 * `SettingsSection` — the same props (React names), the same ClassMap tokens,
 * and the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-solid'

import type {
  SettingsSectionDescriptionProps,
  SettingsSectionFooterProps,
  SettingsSectionHeaderProps,
  SettingsSectionProps,
  SettingsSectionTitleProps,
} from './types.js'

/**
 * Header container for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionHeaderProps}).
 * @returns The rendered section header.
 */
export const SettingsSectionHeader: Component<SettingsSectionHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header data-mol-id={props.dataMolId} class={cm.cn(cm.stack(1), props.className)}>
      {props.children}
    </header>
  )
}

/**
 * Heading element for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionTitleProps}).
 * @returns The rendered section heading.
 */
export const SettingsSectionTitle: Component<SettingsSectionTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h2
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h2>
  )
}

/**
 * Description paragraph for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionDescriptionProps}).
 * @returns The rendered section description.
 */
export const SettingsSectionDescription: Component<SettingsSectionDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Footer action row for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionFooterProps}).
 * @returns The rendered section footer.
 */
export const SettingsSectionFooter: Component<SettingsSectionFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <footer
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ justify: 'end', align: 'center', gap: 'sm' }), props.className)}
    >
      {props.children}
    </footer>
  )
}

/**
 * One configuration section inside a Settings page — Card-wrapped, with
 * title / description header, body slot, and optional footer action row.
 *
 * Also supports composable children without legacy slot props via
 * {@link SettingsSectionHeader}, {@link SettingsSectionTitle},
 * {@link SettingsSectionDescription}, and {@link SettingsSectionFooter}.
 *
 * @param props - Component props (see {@link SettingsSectionProps}).
 * @returns The rendered settings section.
 */
export const SettingsSection: Component<SettingsSectionProps> = (props) => {
  const cm = getClassMap()
  return (
    <ResolveNode node={props.title}>
      {(title, hasTitleNode) => (
        <ResolveNode node={props.description}>
          {(description, hasDescription) => (
            <ResolveNode node={props.footer}>
              {(footer, hasFooter) => {
                const hasLegacy = (): boolean =>
                  hasTitleNode() ||
                  typeof props.title === 'string' ||
                  hasDescription() ||
                  hasFooter()
                return (
                  <Card className={props.className} data-mol-id={props.dataMolId}>
                    <div class={cm.stack(4)}>
                      <Show when={hasLegacy()} fallback={props.children}>
                        <header class={cm.stack(1)}>
                          <h2 class={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'))}>
                            {title()}
                          </h2>
                          <Show when={hasDescription()}>
                            <p class={cm.textSize('sm')}>{description()}</p>
                          </Show>
                        </header>
                        <div>{props.children}</div>
                        <Show when={hasFooter()}>
                          <footer class={cm.flex({ justify: 'end', align: 'center', gap: 'sm' })}>
                            {footer()}
                          </footer>
                        </Show>
                      </Show>
                    </div>
                  </Card>
                )
              }}
            </ResolveNode>
          )}
        </ResolveNode>
      )}
    </ResolveNode>
  )
}

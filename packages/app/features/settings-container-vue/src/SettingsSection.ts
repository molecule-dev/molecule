/**
 * Vue Card-wrapped settings section: heading, optional description, body and
 * optional footer action row.
 *
 * Vue counterpart of `@molecule/app-settings-container-react`'s
 * `SettingsSection` — the same props (React names), the same ClassMap tokens,
 * and the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-vue'

import { hasNode, nodeValue } from './nodes.js'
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
 * @returns The section header component.
 */
export const SettingsSectionHeader = defineComponent({
  name: 'SettingsSectionHeader',
  props: {
    children: null,
    className: String as PropType<SettingsSectionHeaderProps['className']>,
    dataMolId: String as PropType<SettingsSectionHeaderProps['dataMolId']>,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'header',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.stack(1 as const), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Heading element for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionTitleProps}).
 * @returns The section title component.
 */
export const SettingsSectionTitle = defineComponent({
  name: 'SettingsSectionTitle',
  props: {
    children: null,
    className: String as PropType<SettingsSectionTitleProps['className']>,
    dataMolId: String as PropType<SettingsSectionTitleProps['dataMolId']>,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'h2',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Description paragraph for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionDescriptionProps}).
 * @returns The section description component.
 */
export const SettingsSectionDescription = defineComponent({
  name: 'SettingsSectionDescription',
  props: {
    children: null,
    className: String as PropType<SettingsSectionDescriptionProps['className']>,
    dataMolId: String as PropType<SettingsSectionDescriptionProps['dataMolId']>,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'p',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('sm'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Footer action row for composing a {@link SettingsSection}.
 *
 * @param props - Component props (see {@link SettingsSectionFooterProps}).
 * @returns The section footer component.
 */
export const SettingsSectionFooter = defineComponent({
  name: 'SettingsSectionFooter',
  props: {
    children: null,
    className: String as PropType<SettingsSectionFooterProps['className']>,
    dataMolId: String as PropType<SettingsSectionFooterProps['dataMolId']>,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'footer',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.flex({ justify: 'end', align: 'center', gap: 'sm' }), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/**
 * One configuration section inside a Settings page — Card-wrapped, with
 * title / description header, body slot, and optional footer action row.
 *
 * Also supports composable children without legacy slot props via
 * {@link SettingsSectionHeader}, {@link SettingsSectionTitle},
 * {@link SettingsSectionDescription}, and {@link SettingsSectionFooter}.
 *
 * @param props - Component props (see {@link SettingsSectionProps}).
 * @returns The settings section component.
 */
export const SettingsSection = defineComponent({
  name: 'SettingsSection',
  props: {
    // Node-valued props: declared with `null` (any runtime type, no
    // validation — a VNode, a string, or `null` to omit).
    title: null,
    description: null,
    children: null,
    footer: null,
    className: String as PropType<SettingsSectionProps['className']>,
    dataMolId: String as PropType<SettingsSectionProps['dataMolId']>,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      const hasTitle = hasNode(props.title, slots.title) || typeof props.title === 'string'
      const hasDescription = hasNode(props.description, slots.description)
      const hasFooter = hasNode(props.footer, slots.footer)
      const hasLegacy = hasTitle || hasDescription || hasFooter

      return h(
        Card,
        {
          className: props.className,
          'data-mol-id': props.dataMolId,
        },
        {
          default: () => [
            h(
              'div',
              { class: cm.stack(4) },
              hasLegacy
                ? [
                    h('header', { class: cm.stack(1 as const) }, [
                      h(
                        'h2',
                        { class: cm.cn(cm.textSize('lg'), cm.fontWeight('semibold')) },
                        nodeValue(props.title, slots.title),
                      ),
                      hasDescription
                        ? h(
                            'p',
                            { class: cm.textSize('sm') },
                            nodeValue(props.description, slots.description),
                          )
                        : null,
                    ]),
                    h('div', null, defaultChildren),
                    hasFooter
                      ? h(
                          'footer',
                          { class: cm.flex({ justify: 'end', align: 'center', gap: 'sm' }) },
                          nodeValue(props.footer, slots.footer),
                        )
                      : null,
                  ]
                : defaultChildren,
            ),
          ],
        },
      )
    }
  },
})

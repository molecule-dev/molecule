/**
 * Vue Slack logo component.
 *
 * @module
 */

import { computed, defineComponent, h, type PropType } from 'vue'

import { logoSvgAttrs, titleChildren } from './svg-attrs.js'
import type { OAuthLogoProps } from './types.js'

const BRAND_PATHS: { fill: string; d: string }[] = [
  {
    fill: '#36C5F0',
    d: 'M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.527 2.527 0 0 1 2.521 2.522v2.52h-2.521zm0 1.271a2.527 2.527 0 0 1 2.521 2.521 2.527 2.527 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z',
  },
  {
    fill: '#2EB67D',
    d: 'M18.958 8.834a2.528 2.528 0 0 1 2.52-2.521A2.528 2.528 0 0 1 24 8.834a2.527 2.527 0 0 1-2.522 2.521h-2.52v-2.521zm-1.271 0a2.527 2.527 0 0 1-2.521 2.521 2.527 2.527 0 0 1-2.521-2.521V2.522A2.528 2.528 0 0 1 15.166 0a2.528 2.528 0 0 1 2.521 2.522v6.312z',
  },
  {
    fill: '#ECB22E',
    d: 'M15.166 18.958a2.528 2.528 0 0 1 2.521 2.52A2.528 2.528 0 0 1 15.166 24a2.527 2.527 0 0 1-2.521-2.522v-2.52h2.521zm0-1.271a2.527 2.527 0 0 1-2.521-2.521 2.527 2.527 0 0 1 2.521-2.521h6.312A2.528 2.528 0 0 1 24 15.166a2.528 2.528 0 0 1-2.522 2.521h-6.312z',
  },
  {
    fill: '#E01E5A',
    d: 'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z',
  },
]

/**
 * Vue Slack octothorpe mark — official 4-color mark in `'brand'` mode,
 * `currentColor` in `'mono'` mode.
 *
 * Counterpart of `@molecule/app-oauth-logos-react`'s `SlackLogo`, with the
 * same props and the same DOM.
 */
export const SlackLogo = defineComponent({
  name: 'SlackLogo',
  inheritAttrs: false,
  props: {
    size: { type: Number, default: 20 },
    className: String,
    mode: { type: String as PropType<OAuthLogoProps['mode']>, default: 'brand' },
    ariaLabel: { type: String, default: 'Slack' },
    title: String,
  },
  setup(props) {
    const isMono = computed(() => props.mode === 'mono')
    return () =>
      h('svg', { ...logoSvgAttrs(props) }, [
        ...titleChildren(props.title),
        ...BRAND_PATHS.map((path) =>
          h('path', { fill: isMono.value ? 'currentColor' : path.fill, d: path.d }),
        ),
      ])
  },
})

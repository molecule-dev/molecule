/**
 * Vue marked text — the counterpart of `@molecule/app-search-ui-react`'s
 * `Highlight`.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNodeChild } from 'vue'

import { highlightMatches } from '@molecule/app-client-search'
import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Text with the matched terms marked: each term is marked where it starts a
 * word, case-insensitively, through the ClassMap's `resultMark`.
 *
 * @param props - See {@link HighlightProps}.
 * @returns The marked text component.
 */
export const Highlight = defineComponent({
  name: 'Highlight',
  props: {
    text: { type: String, required: true },
    terms: { type: Array as PropType<string[]>, required: true },
    as: { type: String as PropType<'mark' | 'span'>, default: 'mark' },
    children: null,
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    return (): VNodeChild[] => {
      const cm = getClassMap()
      const markClass = cm.cn(cm.resultMark, props.className)
      const tag = props.as === 'span' ? 'span' : 'mark'
      const defaultChildren = toChildArray(slots.default ? slots.default() : props.children)
      return [
        ...highlightMatches(props.text, props.terms).map((seg) =>
          seg.hit ? h(tag, { class: markClass }, [seg.text]) : seg.text,
        ),
        ...defaultChildren,
      ]
    }
  },
})

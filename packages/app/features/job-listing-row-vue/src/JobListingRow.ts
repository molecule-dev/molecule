/**
 * Vue job-board listing row.
 *
 * Vue counterpart of `@molecule/app-job-listing-row-react`'s `JobListingRow` —
 * the same props (React names), the same ClassMap tokens, and the same DOM for
 * the same input.
 *
 * @module
 */

import {
  defineComponent,
  h,
  inject,
  type InjectionKey,
  type PropType,
  provide,
  useId,
  type VNode,
  type VNodeChild,
} from 'vue'

import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

import type { JobListingRowProps } from './types.js'

const rowContext: InjectionKey<{ clickable: boolean; composedTitleId: string }> =
  Symbol('JobListingRow')

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot,
 * applying React's truthiness: the slot wins when present, and a falsy
 * string prop renders nothing (React's `{expr && <…>}` branch).
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrTruthy = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return toChildArray(slot())
  return prop ? toChildArray(prop) : []
}

/**
 * Job-board row — title + company + location + type + salary + posted date
 * with optional leading logo, tag chips, and right-side actions.
 *
 * The location value is prefixed with the same hardcoded 📍 glyph React
 * renders, and the meta fields carry the same literal middle-dot separators
 * (there is no prop to change or localise them). `onClick` covers the whole
 * row with an empty, transparent native button that activates it — the whole
 * row is the click target, named by the title (the `<h3>` itself takes the id
 * the button points at with `aria-labelledby`), with the inner controls above
 * it keeping their own clicks.
 *
 * @param props - Component props (see {@link JobListingRowProps}).
 * @returns The job listing row component.
 */
export const JobListingRow = defineComponent({
  name: 'JobListingRow',
  props: {
    title: null,
    company: null,
    location: null,
    type: null,
    salary: null,
    postedAt: null,
    leading: null,
    actions: null,
    tags: null,
    children: null,
    onClick: { type: Function as PropType<JobListingRowProps['onClick']>, default: undefined },
    ariaLabel: { type: String, default: undefined },
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    // The row's accessible name lives on the title, the way React's useId()
    // names it: the open button points at the `<h3>` with aria-labelledby.
    const nameId = useId()
    const composedTitleId = `${nameId}-composed`
    provide(rowContext, {
      get clickable() {
        return Boolean(props.onClick)
      },
      composedTitleId,
    })

    return (): VNode => {
      const title = slotOrTruthy(slots.title, props.title)
      const company = slotOrTruthy(slots.company, props.company)
      const location = slotOrTruthy(slots.location, props.location)
      const type = slotOrTruthy(slots.type, props.type)
      const salary = slotOrTruthy(slots.salary, props.salary)
      const postedAt = slotOrTruthy(slots.postedAt, props.postedAt)
      const leading = slotOrTruthy(slots.leading, props.leading)
      const actions = slotOrTruthy(slots.actions, props.actions)
      const tags = slotOrTruthy(slots.tags, props.tags)
      const children = toChildArray(slots.default ? slots.default() : props.children)
      const showTitle = children.length === 0 || title.length > 0
      const showMeta =
        children.length === 0 ||
        [location, type, salary, postedAt].some((items) => items.length > 0)
      const contentId = props.onClick && !showTitle ? `${nameId}-content` : undefined
      return h(
        'div',
        {
          id: contentId,
          class: cm.cn(
            cm.flex({ align: 'start', gap: 'md' }),
            cm.sp('p', 3),
            props.onClick ? cm.position('relative') : undefined,
            props.className,
          ),
        },
        [
          // The row's open control: an empty, transparent native button over
          // the whole row (Enter / Space activate it natively), a SIBLING of
          // the slot wrappers rather than their parent. mol-bespoke-button:
          // the whole row is the hit area, not a CTA; the inline background/
          // border/padding are native resets.
          props.onClick
            ? h('button', {
                type: 'button',
                'aria-label': props.ariaLabel,
                'aria-labelledby':
                  props.ariaLabel === undefined ? (showTitle ? nameId : contentId) : undefined,
                'data-mol-id': 'job-listing-row-open',
                onClick: () => props.onClick?.(),
                class: cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer),
                style: { background: 'transparent', border: 'none', padding: 0 },
              })
            : null,
          leading.length > 0 ? h('div', { class: cm.shrink0 }, leading) : null,
          showTitle || company.length || showMeta || tags.length
            ? h('div', { class: cm.cn(cm.flex1, cm.stack(1)) }, [
                showTitle
                  ? h(
                      'h3',
                      { id: nameId, class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold')) },
                      title,
                    )
                  : null,
                company.length > 0 ? h('span', { class: cm.textSize('sm') }, company) : null,
                showMeta
                  ? h('div', { class: cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }) }, [
                      location.length > 0
                        ? h('span', { class: cm.textSize('xs') }, ['📍 ', ...location])
                        : null,
                      type.length > 0
                        ? h('span', { class: cm.textSize('xs') }, ['· ', ...type])
                        : null,
                      salary.length > 0
                        ? h(
                            'span',
                            { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')) },
                            ['· ', ...salary],
                          )
                        : null,
                      postedAt.length > 0
                        ? h('span', { class: cm.textSize('xs') }, ['· ', ...postedAt])
                        : null,
                    ])
                  : null,
                tags.length > 0
                  ? h(
                      'div',
                      {
                        class: cm.cn(
                          cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }),
                          props.onClick ? cm.position('relative') : undefined,
                        ),
                        style: { alignSelf: 'flex-start' },
                      },
                      tags,
                    )
                  : null,
              ])
            : null,
          actions.length > 0
            ? h(
                'div',
                {
                  class: cm.cn(
                    cm.flex({ align: 'center', gap: 'sm' }),
                    cm.shrink0,
                    props.onClick ? cm.position('relative') : undefined,
                  ),
                },
                actions,
              )
            : null,
          ...children,
        ],
      )
    }
  },
})

/** Renders a styled region with the nearest row's overlay and heading settings. */
function setupRegion(
  tag: 'div' | 'span' | 'h3',
  classes: (cm: UIClassMap) => string,
  props: { className?: string; dataMolId?: string },
  readChildren: () => VNodeChild,
  options: { prefix?: string; aboveOverlay?: boolean; alignStart?: boolean } = {},
): () => VNode {
  const cm = getClassMap()
  const row = inject(rowContext, null)
  return () => {
    const children = toChildArray(readChildren())
    return h(
      tag,
      {
        class: cm.cn(
          classes(cm),
          options.aboveOverlay && row?.clickable ? cm.position('relative') : undefined,
          props.className,
        ),
        id: tag === 'h3' && row?.clickable ? row.composedTitleId : undefined,
        'data-mol-id': props.dataMolId,
        style: options.alignStart ? { alignSelf: 'flex-start' } : undefined,
      },
      options.prefix === undefined ? children : [options.prefix, ...children],
    )
  }
}

/** Leading logo or icon for a job listing. */
export const JobListingRowLeading = defineComponent({
  name: 'JobListingRowLeading',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'div',
      (cm) => cm.cn(cm.shrink0),
      props,
      () => (slots.default ? slots.default() : props.children),
    )
  },
})

/** Vertical content stack for a job listing. */
export const JobListingRowBody = defineComponent({
  name: 'JobListingRowBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'div',
      (cm) => cm.cn(cm.flex1, cm.stack(1)),
      props,
      () => (slots.default ? slots.default() : props.children),
    )
  },
})

/** Job title heading and the default accessible name of a composed row. */
export const JobListingRowTitle = defineComponent({
  name: 'JobListingRowTitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'h3',
      (cm) => cm.cn(cm.textSize('base'), cm.fontWeight('semibold')),
      props,
      () => (slots.default ? slots.default() : props.children),
    )
  },
})

/** Employer display for a job listing. */
export const JobListingRowCompany = defineComponent({
  name: 'JobListingRowCompany',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'span',
      (cm) => cm.cn(cm.textSize('sm')),
      props,
      () => (slots.default ? slots.default() : props.children),
    )
  },
})

/** Wrapping row for job listing metadata. */
export const JobListingRowMeta = defineComponent({
  name: 'JobListingRowMeta',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'div',
      (cm) => cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })),
      props,
      () => (slots.default ? slots.default() : props.children),
    )
  },
})

/** Location for a job listing. */
export const JobListingRowLocation = defineComponent({
  name: 'JobListingRowLocation',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'span',
      (cm) => cm.cn(cm.textSize('xs')),
      props,
      () => (slots.default ? slots.default() : props.children),
      { prefix: '📍 ' },
    )
  },
})

/** Employment type for a job listing. */
export const JobListingRowType = defineComponent({
  name: 'JobListingRowType',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'span',
      (cm) => cm.cn(cm.textSize('xs')),
      props,
      () => (slots.default ? slots.default() : props.children),
      { prefix: '· ' },
    )
  },
})

/** Salary range for a job listing. */
export const JobListingRowSalary = defineComponent({
  name: 'JobListingRowSalary',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'span',
      (cm) => cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')),
      props,
      () => (slots.default ? slots.default() : props.children),
      { prefix: '· ' },
    )
  },
})

/** Posted date for a job listing. */
export const JobListingRowPostedAt = defineComponent({
  name: 'JobListingRowPostedAt',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'span',
      (cm) => cm.cn(cm.textSize('xs')),
      props,
      () => (slots.default ? slots.default() : props.children),
      { prefix: '· ' },
    )
  },
})

/** Tags and chips for a job listing. */
export const JobListingRowTags = defineComponent({
  name: 'JobListingRowTags',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'div',
      (cm) => cm.cn(cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' })),
      props,
      () => (slots.default ? slots.default() : props.children),
      { aboveOverlay: true, alignStart: true },
    )
  },
})

/** Action controls for a job listing. */
export const JobListingRowActions = defineComponent({
  name: 'JobListingRowActions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return setupRegion(
      'div',
      (cm) => cm.cn(cm.flex({ align: 'center', gap: 'sm' }), cm.shrink0),
      props,
      () => (slots.default ? slots.default() : props.children),
      { aboveOverlay: true },
    )
  },
})

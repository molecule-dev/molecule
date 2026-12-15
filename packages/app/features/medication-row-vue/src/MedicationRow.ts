/**
 * Vue medication record row — drug name + dosage/form, instructions,
 * prescriber, days-of-supply and refills-remaining readouts, optional
 * pill-color dot and right-side actions.
 *
 * Vue counterpart of `@molecule/app-medication-row-react`'s `MedicationRow` —
 * the same props (React names), the same ClassMap tokens, and the same DOM for
 * the same input.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-vue'
import { toChildArray, useTranslation } from '@molecule/app-vue'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot,
 * applying React's truthiness: the slot wins when present, and a falsy prop
 * renders nothing (React's `{expr && <…>}` branch).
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

/** The flexible body column of a {@link MedicationRow}. */
export const MedicationRowBody = defineComponent({
  name: 'MedicationRowBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.flex1, cm.stack(1), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The header line of a {@link MedicationRow} (name, dosage, form). */
export const MedicationRowHeader = defineComponent({
  name: 'MedicationRowHeader',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'header',
        {
          class: cm.cn(cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The medication name heading inside a {@link MedicationRowHeader}. */
export const MedicationRowName = defineComponent({
  name: 'MedicationRowName',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'h3',
        {
          class: cm.cn(cm.textSize('base'), cm.fontWeight('bold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The dosage readout inside a {@link MedicationRowHeader}. */
export const MedicationRowDosage = defineComponent({
  name: 'MedicationRowDosage',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The instructions paragraph of a {@link MedicationRow}. */
export const MedicationRowInstructions = defineComponent({
  name: 'MedicationRowInstructions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'p',
        {
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The metadata row of a {@link MedicationRow} (prescriber, supply, refills). */
export const MedicationRowMeta = defineComponent({
  name: 'MedicationRowMeta',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The right-side actions container of a {@link MedicationRow}. */
export const MedicationRowActions = defineComponent({
  name: 'MedicationRowActions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.shrink0, props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/**
 * Medication record row — drug name, dosage/form, instructions, prescriber,
 * supply countdown, refills remaining. Used in medication-reminder,
 * patient-facing health portals, pharmacy dashboards.
 *
 * The "Prescribed by" / "N day supply" / "N refills" labels route through
 * `t()` with the same keys and default values React uses.
 *
 * @param props - Component props (the `MedicationRowProps` shape in `types.ts`).
 * @returns The medication row component.
 */
export const MedicationRow = defineComponent({
  name: 'MedicationRow',
  props: {
    // Node-valued props: declared with `null` (any runtime type, no
    // validation — a VNode, a string, or `null` to omit).
    children: null,
    name: null,
    dosage: null,
    form: null,
    color: { type: String, default: undefined },
    instructions: null,
    prescriber: null,
    supplyDays: { type: Number, default: undefined },
    refills: { type: Number, default: undefined },
    actions: null,
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()

    return (): VNode => {
      const defaultChildren = slots.default
        ? toChildArray(slots.default())
        : toChildArray(props.children)
      const name = slotOrTruthy(slots.name, props.name)
      const dosage = slotOrTruthy(slots.dosage, props.dosage)
      const form = slotOrTruthy(slots.form, props.form)
      const instructions = slotOrTruthy(slots.instructions, props.instructions)
      const prescriber = slotOrTruthy(slots.prescriber, props.prescriber)
      const actions = slotOrTruthy(slots.actions, props.actions)
      const hasChildren = defaultChildren.length > 0
      const hasLegacyBody =
        name.length > 0 ||
        dosage.length > 0 ||
        form.length > 0 ||
        instructions.length > 0 ||
        prescriber.length > 0 ||
        props.supplyDays !== undefined ||
        props.refills !== undefined
      const showLegacyBody = !hasChildren || hasLegacyBody

      return h(
        Card,
        { className: props.className },
        {
          default: () => [
            h('div', { class: cm.flex({ align: 'start', gap: 'md' }) }, [
              props.color
                ? h('span', {
                    'aria-hidden': 'true',
                    class: cm.cn(cm.shrink0, cm.roundedFull),
                    style: {
                      width: '24px',
                      height: '24px',
                      background: props.color,
                    },
                  })
                : null,
              showLegacyBody
                ? h('div', { class: cm.cn(cm.flex1, cm.stack(1)) }, [
                    h(
                      'header',
                      { class: cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' }) },
                      [
                        h('h3', { class: cm.cn(cm.textSize('base'), cm.fontWeight('bold')) }, name),
                        dosage.length > 0
                          ? h(
                              'span',
                              { class: cm.cn(cm.textSize('sm'), cm.fontWeight('medium')) },
                              dosage,
                            )
                          : null,
                        form.length > 0 ? h('span', { class: cm.textSize('xs') }, form) : null,
                      ],
                    ),
                    instructions.length > 0
                      ? h('p', { class: cm.textSize('sm') }, instructions)
                      : null,
                    h('div', { class: cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }) }, [
                      prescriber.length > 0
                        ? h('span', { class: cm.textSize('xs') }, [
                            t('medication.prescribedBy', {}, { defaultValue: 'Prescribed by' }),
                            ' ',
                            ...prescriber,
                          ])
                        : null,
                      props.supplyDays !== undefined
                        ? h(
                            'span',
                            { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')) },
                            [
                              '· ',
                              t(
                                'medication.supplyDays',
                                { days: props.supplyDays },
                                { defaultValue: '{{days}} day supply' },
                              ),
                            ],
                          )
                        : null,
                      props.refills !== undefined
                        ? h('span', { class: cm.textSize('xs') }, [
                            '· ',
                            t(
                              'medication.refills',
                              { refills: props.refills },
                              { defaultValue: '{{refills}} refills' },
                            ),
                          ])
                        : null,
                    ]),
                  ])
                : null,
              actions.length > 0 ? h('div', { class: cm.shrink0 }, actions) : null,
              ...defaultChildren,
            ]),
          ],
        },
      )
    }
  },
})

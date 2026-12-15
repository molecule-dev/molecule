/**
 * Solid medication record row — drug name + dosage/form, instructions,
 * prescriber, days-of-supply and refills-remaining readouts, optional
 * pill-color dot and right-side actions.
 *
 * Solid counterpart of `@molecule/app-medication-row-react`'s `MedicationRow`
 * — the same props (React names), the same ClassMap tokens, and the same DOM
 * for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-solid'

import type {
  MedicationRowActionsProps,
  MedicationRowBodyProps,
  MedicationRowDosageProps,
  MedicationRowHeaderProps,
  MedicationRowInstructionsProps,
  MedicationRowMetaProps,
  MedicationRowNameProps,
  MedicationRowProps,
} from './types.js'

/** The flexible body column of a {@link MedicationRow}. */
export const MedicationRowBody: Component<MedicationRowBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.flex1, cm.stack(1), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/** The header line of a {@link MedicationRow} (name, dosage, form). */
export const MedicationRowHeader: Component<MedicationRowHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/** The medication name heading inside a {@link MedicationRowHeader}. */
export const MedicationRowName: Component<MedicationRowNameProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/** The dosage readout inside a {@link MedicationRowHeader}. */
export const MedicationRowDosage: Component<MedicationRowDosageProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** The instructions paragraph of a {@link MedicationRow}. */
export const MedicationRowInstructions: Component<MedicationRowInstructionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/** The metadata row of a {@link MedicationRow} (prescriber, supply, refills). */
export const MedicationRowMeta: Component<MedicationRowMetaProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** The right-side actions container of a {@link MedicationRow}. */
export const MedicationRowActions: Component<MedicationRowActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.shrink0, props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Medication record row — drug name, dosage/form, instructions, prescriber,
 * supply countdown, refills remaining. Used in medication-reminder,
 * patient-facing health portals, pharmacy dashboards.
 *
 * The "Prescribed by" / "N day supply" / "N refills" labels route through
 * `t()` with the same keys and default values React uses.
 *
 * @param props - Component props (see {@link MedicationRowProps}).
 * @returns The rendered medication row.
 */
export const MedicationRow: Component<MedicationRowProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const content = resolveNode(() => props.children)
  const nameNode = resolveNode(() => props.name)
  const dosageNode = resolveNode(() => props.dosage)
  const formNode = resolveNode(() => props.form)
  const instructionsNode = resolveNode(() => props.instructions)
  const prescriberNode = resolveNode(() => props.prescriber)
  const hasLegacyBody = (): boolean =>
    rendersNode(nameNode()) ||
    rendersNode(dosageNode()) ||
    rendersNode(formNode()) ||
    rendersNode(instructionsNode()) ||
    rendersNode(prescriberNode()) ||
    props.supplyDays !== undefined ||
    props.refills !== undefined
  const showLegacyBody = (): boolean => !rendersNode(content()) || hasLegacyBody()

  return (
    <Card className={props.className}>
      <div class={cm.flex({ align: 'start', gap: 'md' })}>
        <Show when={props.color}>
          <span
            aria-hidden="true"
            class={cm.cn(cm.shrink0, cm.roundedFull)}
            style={{ width: '24px', height: '24px', background: props.color }}
          />
        </Show>
        <Show when={showLegacyBody()}>
          <div class={cm.cn(cm.flex1, cm.stack(1))}>
            <header class={cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' })}>
              <h3 class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'))}>{nameNode()}</h3>
              <PresentWhileNode node={dosageNode()}>
                {(dosage) => (
                  <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>{dosage()}</span>
                )}
              </PresentWhileNode>
              <PresentWhileNode node={formNode()}>
                {(form) => <span class={cm.textSize('xs')}>{form()}</span>}
              </PresentWhileNode>
            </header>
            <PresentWhileNode node={instructionsNode()}>
              {(instructions) => <p class={cm.textSize('sm')}>{instructions()}</p>}
            </PresentWhileNode>
            <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              <PresentWhileNode node={prescriberNode()}>
                {(prescriber) => (
                  <span class={cm.textSize('xs')}>
                    {t('medication.prescribedBy', {}, { defaultValue: 'Prescribed by' })}{' '}
                    {prescriber()}
                  </span>
                )}
              </PresentWhileNode>
              <Show when={props.supplyDays !== undefined}>
                <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                  {'· '}
                  {t(
                    'medication.supplyDays',
                    { days: props.supplyDays ?? 0 },
                    { defaultValue: '{{days}} day supply' },
                  )}
                </span>
              </Show>
              <Show when={props.refills !== undefined}>
                <span class={cm.textSize('xs')}>
                  {'· '}
                  {t(
                    'medication.refills',
                    { refills: props.refills ?? 0 },
                    { defaultValue: '{{refills}} refills' },
                  )}
                </span>
              </Show>
            </div>
          </div>
        </Show>
        <PresentWhileNode node={props.actions}>
          {(actions) => <div class={cm.shrink0}>{actions()}</div>}
        </PresentWhileNode>
        {content()}
      </div>
    </Card>
  )
}

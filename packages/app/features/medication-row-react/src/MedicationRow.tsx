import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link MedicationRow}. */
export interface MedicationRowProps {
  /** Content to compose directly inside the row. */
  children?: ReactNode
  /** Drug name (optional when composing with `children`). */
  name?: ReactNode
  /** Dosage display ("10mg", "1 tablet"). */
  dosage?: ReactNode
  /** Form (tablet, capsule, liquid, etc.). */
  form?: ReactNode
  /** Optional accent color (typically used to differentiate pill colors). */
  color?: string
  /** Instructions text ("Take with food"). */
  instructions?: ReactNode
  /** Prescriber display. */
  prescriber?: ReactNode
  /** Days of supply remaining. */
  supplyDays?: number
  /** Refills remaining. */
  refills?: number
  /** Right-side actions (Mark taken, Refill, Edit). */
  actions?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link MedicationRowBody}. */
export interface MedicationRowBodyProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowHeader}. */
export interface MedicationRowHeaderProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowName}. */
export interface MedicationRowNameProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowDosage}. */
export interface MedicationRowDosageProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowInstructions}. */
export interface MedicationRowInstructionsProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowMeta}. */
export interface MedicationRowMetaProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowActions}. */
export interface MedicationRowActionsProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/**
 * The flexible body column of a {@link MedicationRow}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowBody({
  children,
  className,
  dataMolId,
}: MedicationRowBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(1 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The header line of a {@link MedicationRow} (name, dosage, form).
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowHeader({
  children,
  className,
  dataMolId,
}: MedicationRowHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The medication name heading inside a {@link MedicationRowHeader}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowName({
  children,
  className,
  dataMolId,
}: MedicationRowNameProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * The dosage readout inside a {@link MedicationRowHeader}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowDosage({
  children,
  className,
  dataMolId,
}: MedicationRowDosageProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The instructions paragraph of a {@link MedicationRow}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowInstructions({
  children,
  className,
  dataMolId,
}: MedicationRowInstructionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * The metadata row of a {@link MedicationRow} (prescriber, supply, refills).
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowMeta({
  children,
  className,
  dataMolId,
}: MedicationRowMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The right-side actions container of a {@link MedicationRow}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MedicationRowActions({
  children,
  className,
  dataMolId,
}: MedicationRowActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Medication record row — drug name, dosage/form, instructions,
 * prescriber, supply countdown, refills remaining. Used in
 * medication-reminder, patient-facing health portals, pharmacy
 * dashboards.
 * @param props - Component props (see {@link MedicationRowProps}).
 */
export function MedicationRow({
  children,
  name: nameProp,
  dosage: dosageProp,
  form: formProp,
  color,
  instructions: instructionsProp,
  prescriber: prescriberProp,
  supplyDays,
  refills,
  actions: actionsProp,
  className,
}: MedicationRowProps): JSX.Element {
  const name = slot(nameProp)
  const dosage = slot(dosageProp)
  const form = slot(formProp)
  const instructions = slot(instructionsProp)
  const prescriber = slot(prescriberProp)
  const actions = slot(actionsProp)
  const hasChildren = slot(children) != null
  const hasLegacyBody =
    name != null ||
    dosage != null ||
    form != null ||
    instructions != null ||
    prescriber != null ||
    supplyDays !== undefined ||
    refills !== undefined
  const showLegacyBody = !hasChildren || hasLegacyBody
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Card className={className}>
      <Box as="div" className={cm.flex({ align: 'start', gap: 'md' })}>
        {color && (
          <Box
            as="span"
            aria-hidden
            className={cm.cn(cm.shrink0, cm.roundedFull)}
            style={{ width: 24, height: 24 }}
            webStyle={{ background: color }}
          />
        )}
        {showLegacyBody && (
          <Box as="div" className={cm.cn(cm.flex1, cm.stack(1 as const))}>
            <Box as="header" className={cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' })}>
              <Text as="h3" className={cm.cn(cm.textSize('base'), cm.fontWeight('bold'))}>
                {name}
              </Text>
              {dosage && (
                <Box as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>
                  {dosage}
                </Box>
              )}
              {form && (
                <Box as="span" className={cm.textSize('xs')}>
                  {form}
                </Box>
              )}
            </Box>
            {instructions && (
              <Text as="p" className={cm.textSize('sm')}>
                {instructions}
              </Text>
            )}
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              {prescriber && (
                <Box as="span" className={cm.textSize('xs')}>
                  {t('medication.prescribedBy', {}, { defaultValue: 'Prescribed by' })} {prescriber}
                </Box>
              )}
              {supplyDays !== undefined && (
                <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                  ·{' '}
                  {t(
                    'medication.supplyDays',
                    { days: supplyDays },
                    { defaultValue: '{{days}} day supply' },
                  )}
                </Text>
              )}
              {refills !== undefined && (
                <Text as="span" className={cm.textSize('xs')}>
                  · {t('medication.refills', { refills }, { defaultValue: '{{refills}} refills' })}
                </Text>
              )}
            </Box>
          </Box>
        )}
        {actions && (
          <Box as="div" className={cm.shrink0}>
            {actions}
          </Box>
        )}
        {children}
      </Box>
    </Card>
  )
}

/**
 * Types of `@molecule/app-medication-row-solid` — the Solid counterpart of
 * `@molecule/app-medication-row-react`, same props and DOM.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props for the {@link MedicationRow} component. */
export interface MedicationRowProps {
  /** Content to compose directly inside the row. */
  children?: JSX.Element
  /** Drug name (optional when composing with `children`). */
  name?: JSX.Element
  /** Dosage display ("10mg", "1 tablet"). */
  dosage?: JSX.Element
  /** Form (tablet, capsule, liquid, etc.). */
  form?: JSX.Element
  /** Optional accent color (typically used to differentiate pill colors). */
  color?: string
  /** Instructions text ("Take with food"). */
  instructions?: JSX.Element
  /** Prescriber display. */
  prescriber?: JSX.Element
  /** Days of supply remaining. */
  supplyDays?: number
  /** Refills remaining. */
  refills?: number
  /** Right-side actions (Mark taken, Refill, Edit). */
  actions?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props for {@link MedicationRowBody}. */
export interface MedicationRowBodyProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowHeader}. */
export interface MedicationRowHeaderProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowName}. */
export interface MedicationRowNameProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowDosage}. */
export interface MedicationRowDosageProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowInstructions}. */
export interface MedicationRowInstructionsProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowMeta}. */
export interface MedicationRowMetaProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowActions}. */
export interface MedicationRowActionsProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

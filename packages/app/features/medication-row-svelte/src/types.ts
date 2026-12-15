/**
 * Types of `@molecule/app-medication-row-svelte` — the Svelte counterpart of
 * `@molecule/app-medication-row-react`, same props and DOM.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Props for the {@link MedicationRow} component. */
export interface MedicationRowProps {
  /** Content to compose directly inside the row. */
  children?: Snippet | string
  /** Drug name — a snippet or a plain string. */
  name?: Snippet | string
  /** Dosage display ("10mg", "1 tablet") — a snippet or a plain string. */
  dosage?: Snippet | string
  /** Form (tablet, capsule, liquid, etc.) — a snippet or a plain string. */
  form?: Snippet | string
  /** Optional accent color (typically used to differentiate pill colors). */
  color?: string
  /** Instructions text ("Take with food") — a snippet or a plain string. */
  instructions?: Snippet | string
  /** Prescriber display — a snippet or a plain string. */
  prescriber?: Snippet | string
  /** Days of supply remaining. */
  supplyDays?: number
  /** Refills remaining. */
  refills?: number
  /** Right-side actions (Mark taken, Refill, Edit) — a snippet. */
  actions?: Snippet
  /** Extra classes. */
  className?: string
}

/** Props for {@link MedicationRowBody}. */
export interface MedicationRowBodyProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowHeader}. */
export interface MedicationRowHeaderProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowName}. */
export interface MedicationRowNameProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowDosage}. */
export interface MedicationRowDosageProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowInstructions}. */
export interface MedicationRowInstructionsProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowMeta}. */
export interface MedicationRowMetaProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowActions}. */
export interface MedicationRowActionsProps {
  /** Region content. */
  children?: Snippet | string
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

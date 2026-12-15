/**
 * Types of `@molecule/app-medication-row-angular` — the Angular counterpart of
 * `@molecule/app-medication-row-react`, same props and DOM.
 *
 * @module
 */

/**
 * Props accepted by {@link MedicationRow} — the same props
 * `@molecule/app-medication-row-react` accepts. Node props (`name`, `dosage`,
 * `form`, `instructions`, `prescriber`, `actions`) are projected content in
 * Angular (an input cannot carry a node), so they are typed `unknown`: pass
 * node content as `[slot=<name>]` children of the host element, and plain
 * strings as the input.
 */
export interface MedicationRowProps {
  /** Content to compose directly inside the row. */
  children?: unknown
  /** Drug name — a string input, or `[slot=name]` projected content. */
  name?: unknown
  /** Dosage display ("10mg", "1 tablet") — a string input, or `[slot=dosage]` content. */
  dosage?: unknown
  /** Form (tablet, capsule, liquid, etc.) — a string input, or `[slot=form]` content. */
  form?: unknown
  /** Optional accent color (typically used to differentiate pill colors). */
  color?: string
  /** Instructions text ("Take with food") — a string input, or `[slot=instructions]` content. */
  instructions?: unknown
  /** Prescriber display — a string input, or `[slot=prescriber]` content. */
  prescriber?: unknown
  /** Days of supply remaining. */
  supplyDays?: number
  /** Refills remaining. */
  refills?: number
  /** Right-side actions — a string input, or `[slot=actions]` content. */
  actions?: unknown
  /** Extra classes. */
  className?: string
}

/** Props for {@link MedicationRowBody}. */
export interface MedicationRowBodyProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowHeader}. */
export interface MedicationRowHeaderProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowName}. */
export interface MedicationRowNameProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowDosage}. */
export interface MedicationRowDosageProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowInstructions}. */
export interface MedicationRowInstructionsProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowMeta}. */
export interface MedicationRowMetaProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MedicationRowActions}. */
export interface MedicationRowActionsProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

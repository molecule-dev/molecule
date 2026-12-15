/**
 * Types for the Vue job-board listing row.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props for {@link JobListingRow}. */
export interface JobListingRowProps {
  /** Title of the role. */
  title?: VNodeChild
  /** Content placed after the listing fields. */
  children?: VNodeChild
  /** Company / employer display. */
  company?: VNodeChild
  /** Location string ("Remote · US" / "London, UK"). */
  location?: VNodeChild
  /** Employment type ("Full-time", "Contract", "Internship"). */
  type?: VNodeChild
  /** Salary range display ("$80k–$120k"). */
  salary?: VNodeChild
  /** Posted-at relative or absolute display. */
  postedAt?: VNodeChild
  /** Optional company logo / icon. */
  leading?: VNodeChild
  /** Optional right-side actions (Save, Apply). */
  actions?: VNodeChild
  /** Tags / chips (Remote, React, Hybrid). */
  tags?: VNodeChild
  /**
   * Activates the row: while it is set, an empty, transparent native button
   * covers the whole row and calls this on click — the whole row is the click
   * target, and Enter / Space activate the button natively. The row is named
   * by the title (the `<h3>` itself takes the id the button points at with
   * `aria-labelledby`); the `actions` and `tags` slots sit above the button
   * and keep their own clicks.
   */
  onClick?: () => void
  /** Accessible name of the open button when using custom content. */
  ariaLabel?: string
  /** Extra classes. */
  className?: string
}

interface RegionProps {
  /** Content of the listing region. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Selector identifier for the region. */
  dataMolId?: string
}

/** Props for {@link JobListingRowLeading}. */
export interface JobListingRowLeadingProps extends RegionProps {}
/** Props for {@link JobListingRowBody}. */
export interface JobListingRowBodyProps extends RegionProps {}
/** Props for {@link JobListingRowTitle}. */
export interface JobListingRowTitleProps extends RegionProps {}
/** Props for {@link JobListingRowCompany}. */
export interface JobListingRowCompanyProps extends RegionProps {}
/** Props for {@link JobListingRowMeta}. */
export interface JobListingRowMetaProps extends RegionProps {}
/** Props for {@link JobListingRowLocation}. */
export interface JobListingRowLocationProps extends RegionProps {}
/** Props for {@link JobListingRowType}. */
export interface JobListingRowTypeProps extends RegionProps {}
/** Props for {@link JobListingRowSalary}. */
export interface JobListingRowSalaryProps extends RegionProps {}
/** Props for {@link JobListingRowPostedAt}. */
export interface JobListingRowPostedAtProps extends RegionProps {}
/** Props for {@link JobListingRowTags}. */
export interface JobListingRowTagsProps extends RegionProps {}
/** Props for {@link JobListingRowActions}. */
export interface JobListingRowActionsProps extends RegionProps {}

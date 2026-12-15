/** Context used by the row's heading and interactive regions. */
export interface RowContext {
  readonly clickable: boolean
  readonly composedTitleId: string
}

/** Identifies the nearest job listing row. */
export const jobListingRowContext = Symbol('JobListingRow')

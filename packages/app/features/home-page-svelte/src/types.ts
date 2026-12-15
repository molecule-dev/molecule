/**
 * Types for the Svelte home page.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Props for {@link Home}. */
export interface HomeProps {
  /** Extra classes merged onto the root container. */
  className?: string
  /** Optional custom content rendered below the greeting headline. */
  children?: Snippet | string
}

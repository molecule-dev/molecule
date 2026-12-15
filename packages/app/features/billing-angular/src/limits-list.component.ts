/**
 * LimitsList component (React parity).
 *
 * @module
 */

import { Component } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { LimitsListProps } from './types.js'

/**
 * LimitsList component.
 *
 * The Angular counterpart of `@molecule/app-billing-react`'s `LimitsList`:
 * the container of a tier's feature list, rendered as a stacked `<ul>`. The
 * host IS that `<ul>` (`ul[mol-pricing-limits-list]`), matching React's root
 * exactly; the rows are projected content.
 */
@Component({
  selector: 'ul[mol-pricing-limits-list]',
  standalone: true,
  inputs: ['className'],
  host: {
    '[class]': 'classes()',
    'data-mol-id': 'pricing-limits-list',
  },
  template: `<ng-content></ng-content>`,
})
export class LimitsList implements LimitsListProps {
  /** Optional extra className applied to the `<ul>` container. */
  className?: string

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /**
   * The list's class list.
   *
   * @returns The class string React computes for the `<ul>`.
   */
  classes(): string {
    return this.cm.cn(this.cm.stack(3), this.className)
  }
}

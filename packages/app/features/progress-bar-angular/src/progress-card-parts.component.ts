/**
 * Compound sub-components for {@link ProgressCard} (React parity).
 *
 * @module
 */

import { Component } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Header row for a progress card's heading group and value display. */
@Component({
  selector: 'div[mol-progress-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class ProgressCardHeader {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), this.className)
  }
}

/** Group for the card's leading icon and title/description stack. */
@Component({
  selector: 'div[mol-progress-card-heading]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class ProgressCardHeading {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Title heading inside a progress card. */
@Component({
  selector: 'h3[mol-progress-card-title]',
  standalone: true,
  inputs: ['id', 'className', 'dataMolId'],
  host: {
    '[attr.id]': 'id ?? null',
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class ProgressCardTitle {
  /** Optional element id (e.g. for linking a `ProgressBar`'s `labelledBy`). */
  id?: string
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), this.className)
  }
}

/** Supporting description below the title inside a progress card. */
@Component({
  selector: 'p[mol-progress-card-description]',
  standalone: true,
  inputs: ['id', 'className', 'dataMolId'],
  host: {
    '[attr.id]': 'id ?? null',
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class ProgressCardDescription {
  /** Optional element id (e.g. for linking a `ProgressBar`'s `describedBy`). */
  id?: string
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Value display on the right side of a progress card header. */
@Component({
  selector: 'span[mol-progress-card-value]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class ProgressCardValue {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), this.className)
  }
}

/** Footer row below the progress bar for metadata or actions. */
@Component({
  selector: 'div[mol-progress-card-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class ProgressCardFooter {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), this.className)
  }
}

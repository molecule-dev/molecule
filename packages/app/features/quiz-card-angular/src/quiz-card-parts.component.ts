/**
 * Compound sub-components for {@link QuizCard} (React parity).
 *
 * @module
 */

import { Component } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Header row for progress and timer metadata above the question. */
@Component({
  selector: 'header[mol-quiz-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class QuizCardHeader {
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

/** Compact progress label (e.g. `2 / 10`) inside a quiz card header. */
@Component({
  selector: 'span[mol-quiz-card-progress]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class QuizCardProgress {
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
    return cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), this.className)
  }
}

/** Question heading inside a quiz card. */
@Component({
  selector: 'h2[mol-quiz-card-question]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class QuizCardQuestion {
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
    return cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), this.className)
  }
}

/** Stacked container for quiz answer options. */
@Component({
  selector: 'div[mol-quiz-card-options]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class QuizCardOptions {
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
    return cm.cn(cm.stack(2), this.className)
  }
}

/** Supporting explanation shown for a quiz question. */
@Component({
  selector: 'p[mol-quiz-card-explanation]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class QuizCardExplanation {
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

/** Footer row for submit/next actions or quiz metadata. */
@Component({
  selector: 'div[mol-quiz-card-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class QuizCardFooter {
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

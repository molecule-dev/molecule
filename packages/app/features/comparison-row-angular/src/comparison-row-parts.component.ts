/**
 * Angular composable sub-components for {@link ComparisonRow}: header stack,
 * label, period sub-label, values row, current value, previous value, and
 * delta chip.
 *
 * @module
 */

import { Component } from '@angular/core'

import type { ColorVariant, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Left-side label/period stack for {@link ComparisonRow}. */
@Component({
  selector: 'div[mol-comparison-row-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowHeader {
  /** Extra classes on the header stack. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the header stack's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(0), this.className)
  }
}

/** Metric label for {@link ComparisonRow}. */
@Component({
  selector: 'span[mol-comparison-row-label]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowLabel {
  /** Extra classes on the label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the label's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('xs'), this.cm().fontWeight('semibold'), this.className)
  }
}

/** Supporting period label for {@link ComparisonRow}. */
@Component({
  selector: 'span[mol-comparison-row-period]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowPeriod {
  /** Extra classes on the period label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the period label's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('xs'), this.className)
  }
}

/** Right-side baseline-aligned values row for {@link ComparisonRow}. */
@Component({
  selector: 'div[mol-comparison-row-values]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowValues {
  /** Extra classes on the values container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the values container's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().flex({ align: 'baseline', gap: 'sm' }), this.className)
  }
}

/** Primary current-period value for {@link ComparisonRow}. */
@Component({
  selector: 'span[mol-comparison-row-value]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowValue {
  /** Extra classes on the value text. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the current value's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('lg'), this.cm().fontWeight('bold'), this.className)
  }
}

/** Muted, struck-through previous-period value for {@link ComparisonRow}. */
@Component({
  selector: 'span[mol-comparison-row-previous]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[style.text-decoration]': "'line-through'",
    '[style.opacity]': '0.6',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowPrevious {
  /** Extra classes on the previous value. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the previous value's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('xs'), this.className)
  }
}

/** Delta indicator chip for {@link ComparisonRow}. */
@Component({
  selector: 'span[mol-comparison-row-delta]',
  standalone: true,
  inputs: ['tone', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ComparisonRowDelta {
  /** Optional semantic color tone (`success`, `error`, `secondary`, etc.). */
  tone?: ColorVariant
  /** Extra classes on the delta chip. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the delta chip's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().textSize('xs'),
      this.cm().fontWeight('semibold'),
      this.tone ? this.cm().textTone(this.tone) : undefined,
      this.className,
    )
  }
}

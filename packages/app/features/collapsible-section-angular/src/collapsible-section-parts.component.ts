/**
 * Angular composable sub-components for {@link CollapsibleSection}: header row,
 * title heading, actions container, and body container.
 *
 * @module
 */

import { Component } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Header row container for {@link CollapsibleSection}. */
@Component({
  selector: 'div[mol-collapsible-section-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class CollapsibleSectionHeader {
  /** Extra classes on the header row. */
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
   * Computes the header row's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', justify: 'between', gap: 'sm' }),
      this.cm().w('full'),
      this.cm().textSize('sm'),
      this.cm().fontWeight('semibold'),
      this.className,
    )
  }
}

/** Section title heading for {@link CollapsibleSection}. */
@Component({
  selector: 'h3[mol-collapsible-section-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class CollapsibleSectionTitle {
  /** Extra classes on the title heading. */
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
   * Computes the title heading's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('semibold'), this.className)
  }
}

/** Right-side actions container for {@link CollapsibleSection}. */
@Component({
  selector: 'div[mol-collapsible-section-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class CollapsibleSectionActions {
  /** Extra classes on the actions container. */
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
   * Computes the actions container's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().shrink0, this.className)
  }
}

/** Body container for {@link CollapsibleSection}. */
@Component({
  selector: 'div[mol-collapsible-section-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[attr.class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class CollapsibleSectionBody {
  /** Extra classes on the body container. */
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
   * Computes the body container's class list (or null when empty).
   * @returns The class string or null.
   */
  classes(): string | null {
    return this.cm().cn(this.className) || null
  }
}

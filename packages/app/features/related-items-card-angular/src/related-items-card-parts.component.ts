/**
 * Compound sub-components for {@link RelatedItemsCard} (React parity).
 *
 * @module
 */

import { Component } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Header row for a related items card's heading group and actions. */
@Component({
  selector: 'header[mol-related-items-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardHeader {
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

/** Group for the card's leading icon and title. */
@Component({
  selector: 'div[mol-related-items-card-heading]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardHeading {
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

/** Title heading inside a related items card. */
@Component({
  selector: 'h3[mol-related-items-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardTitle {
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

/** Right-aligned group for header actions and links. */
@Component({
  selector: 'div[mol-related-items-card-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardActions {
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

/** Stacked list container for related items. */
@Component({
  selector: 'ul[mol-related-items-card-list]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardList {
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

/** Single item row inside a {@link RelatedItemsCardList}. */
@Component({
  selector: 'li[mol-related-items-card-item]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[attr.class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardItem {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string, or null when empty.
   */
  classes(): string | null {
    const cm = getClassMap()
    return cm.cn(this.className) || null
  }
}

/** Empty state container inside a related items card. */
@Component({
  selector: 'div[mol-related-items-card-empty]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class RelatedItemsCardEmpty {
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

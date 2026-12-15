import { Component } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

import type {
  IntegrationCardActionsProps,
  IntegrationCardBodyProps,
  IntegrationCardDescriptionProps,
  IntegrationCardIconProps,
  IntegrationCardTitleProps,
} from './types.js'

/** Integration icon or logo. */
@Component({
  selector: 'div[mol-integration-card-icon]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class IntegrationCardIcon implements IntegrationCardIconProps {
  /** Extra classes on the region. */
  className?: string
  /** Region identifier. */
  dataMolId?: string

  /**
   * Combines the region's default styling with the caller's classes.
   * @returns The merged class name.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.shrink0, this.className)
  }
}

/** Main content column. */
@Component({
  selector: 'div[mol-integration-card-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class IntegrationCardBody implements IntegrationCardBodyProps {
  /** Extra classes on the region. */
  className?: string
  /** Region identifier. */
  dataMolId?: string

  /**
   * Combines the region's default styling with the caller's classes.
   * @returns The merged class name.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex1, cm.stack(2), this.className)
  }
}

/** Integration heading. */
@Component({
  selector: 'h3[mol-integration-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class IntegrationCardTitle implements IntegrationCardTitleProps {
  /** Extra classes on the region. */
  className?: string
  /** Region identifier. */
  dataMolId?: string

  /**
   * Combines the region's default styling with the caller's classes.
   * @returns The merged class name.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), this.className)
  }
}

/** Supporting description. */
@Component({
  selector: 'p[mol-integration-card-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class IntegrationCardDescription implements IntegrationCardDescriptionProps {
  /** Extra classes on the region. */
  className?: string
  /** Region identifier. */
  dataMolId?: string

  /**
   * Combines the region's default styling with the caller's classes.
   * @returns The merged class name.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Connection status and actions. */
@Component({
  selector: 'div[mol-integration-card-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class IntegrationCardActions implements IntegrationCardActionsProps {
  /** Extra classes on the region. */
  className?: string
  /** Region identifier. */
  dataMolId?: string

  /**
   * Combines the region's default styling with the caller's classes.
   * @returns The merged class name.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), this.className)
  }
}

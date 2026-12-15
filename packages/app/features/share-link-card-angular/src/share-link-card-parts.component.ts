/**
 * Compound sub-components for {@link ShareLinkCard}.
 *
 * @module
 */

import { Component, Directive } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Common inputs and host bindings for the share-link card regions. */
@Directive({
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
})
abstract class ShareLinkCardRegion {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   *
   * @returns The merged class string.
   */
  protected abstract classes(): string
}

/** Header container for {@link ShareLinkCard} title and description. */
@Component({
  selector: 'header[mol-share-link-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class ShareLinkCardHeader extends ShareLinkCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.stack(1 as const), this.className)
  }
}

/** Heading for {@link ShareLinkCard}. */
@Component({
  selector: 'h3[mol-share-link-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class ShareLinkCardTitle extends ShareLinkCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), this.className)
  }
}

/** Supporting description text for {@link ShareLinkCard}. */
@Component({
  selector: 'p[mol-share-link-card-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class ShareLinkCardDescription extends ShareLinkCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Centered container for a QR code inside {@link ShareLinkCard}. */
@Component({
  selector: 'div[mol-share-link-card-qr]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class ShareLinkCardQr extends ShareLinkCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', justify: 'center' }), cm.sp('py', 2), this.className)
  }
}

/** Footer row for {@link ShareLinkCard} controls or secondary actions. */
@Component({
  selector: 'div[mol-share-link-card-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class ShareLinkCardFooter extends ShareLinkCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), this.className)
  }
}

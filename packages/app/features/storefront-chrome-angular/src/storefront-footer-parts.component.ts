/**
 * Compound sub-components for {@link StorefrontFooter}.
 *
 * @module
 */

import { Component, Directive } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Common inputs and host bindings for the storefront footer regions. */
@Directive({
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
})
abstract class StorefrontFooterRegion {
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

/** Multi-column grid wrapper for {@link StorefrontFooter}. */
@Component({
  selector: 'div[mol-storefront-footer-columns]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterColumns extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.maxW('[1280px]'),
      cm.mxAuto,
      cm.sp('px', 6),
      cm.grid({ cols: 1, gap: 'xl' }),
      cm.storefrontChromeFooterColumns,
      this.className,
    )
  }
}

/** Brand column wrapper for {@link StorefrontFooter}. */
@Component({
  selector: 'div[mol-storefront-footer-brand]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterBrand extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.storefrontChromeFooterBrandCol, this.className)
  }
}

/** Brand mark heading block for {@link StorefrontFooter}. */
@Component({
  selector: 'div[mol-storefront-footer-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterTitle extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('xl'), cm.sp('mb', 4), cm.storefrontChromeFooterBrand, this.className)
  }
}

/** Tagline paragraph for {@link StorefrontFooter}. */
@Component({
  selector: 'p[mol-storefront-footer-tagline]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterTagline extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterTagline, this.className)
  }
}

/** Single column wrapper for {@link StorefrontFooter}. */
@Component({
  selector: 'div[mol-storefront-footer-column]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[attr.class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterColumn {
  /** Extra classes on the column. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the column's class attribute, or `null` when empty.
   *
   * @returns The class string or null.
   */
  classes(): string | null {
    const merged = getClassMap().cn(this.className)
    return merged || null
  }
}

/** Column heading for {@link StorefrontFooter}. */
@Component({
  selector: 'h4[mol-storefront-footer-column-heading]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterColumnHeading extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.fontWeight('bold'),
      cm.sp('mb', 4),
      cm.textSize('sm'),
      cm.storefrontChromeFooterHeading,
      this.className,
    )
  }
}

/** Bottom divider row for {@link StorefrontFooter}. */
@Component({
  selector: 'div[mol-storefront-footer-bottom]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterBottom extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.maxW('[1280px]'),
      cm.mxAuto,
      cm.sp('px', 6),
      cm.sp('pt', 12),
      cm.sp('mt', 12),
      cm.storefrontChromeFooterDivider,
      this.className,
    )
  }
}

/** Copyright paragraph for {@link StorefrontFooter}. */
@Component({
  selector: 'p[mol-storefront-footer-copyright]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class StorefrontFooterCopyright extends StorefrontFooterRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterCopyright, this.className)
  }
}

/**
 * Compound sub-components for {@link SubscriptionPlanCard}.
 *
 * @module
 */

import { Component, Directive } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Common inputs and host bindings for the subscription plan card regions. */
@Directive({
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
})
abstract class SubscriptionPlanCardRegion {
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

/** Header container for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'header[mol-subscription-plan-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardHeader extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.stack(1 as const), this.className)
  }
}

/** Badge label for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'span[mol-subscription-plan-card-badge]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardBadge extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), this.className)
  }
}

/** Plan name heading for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'h3[mol-subscription-plan-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardTitle extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), this.className)
  }
}

/** Plan description paragraph for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'p[mol-subscription-plan-card-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardDescription extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Baseline-aligned price row for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'div[mol-subscription-plan-card-price]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardPrice extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'baseline', gap: 'xs' }), this.className)
  }
}

/** Primary price amount text for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'span[mol-subscription-plan-card-amount]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardAmount extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), this.className)
  }
}

/** Billing interval label for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'span[mol-subscription-plan-card-interval]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardInterval extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Feature checklist container for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'ul[mol-subscription-plan-card-features]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardFeatures extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.stack(2), this.className)
  }
}

/** Footer / CTA container for {@link SubscriptionPlanCard}. */
@Component({
  selector: 'div[mol-subscription-plan-card-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class SubscriptionPlanCardFooter extends SubscriptionPlanCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

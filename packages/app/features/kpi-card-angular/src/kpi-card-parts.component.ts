import { Component, Directive } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

/** Common inputs and host bindings for the KPI card regions. */
@Directive({
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
})
abstract class KpiCardRegion {
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the region's class list.
   * @returns The merged class string.
   */
  protected abstract classes(): string
}

/** Header row for a metric label and actions. */
@Component({
  selector: 'div[mol-kpi-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class KpiCardHeader extends KpiCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), this.className)
  }
}

/** Group for the metric icon and title. */
@Component({
  selector: 'div[mol-kpi-card-heading]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class KpiCardHeading extends KpiCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Container for a leading metric icon. */
@Component({
  selector: 'span[mol-kpi-card-icon]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class KpiCardIcon extends KpiCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.shrink0, this.className)
  }
}

/** Label for the metric. */
@Component({
  selector: 'span[mol-kpi-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId', 'upperLabel'],
  template: '<ng-content></ng-content>',
})
export class KpiCardTitle extends KpiCardRegion {
  /** Use the compact uppercase label style. */
  upperLabel?: boolean

  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(
      this.upperLabel
        ? cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.kpiCardTitleUppercase)
        : cm.cn(cm.textSize('sm'), cm.fontWeight('medium')),
      this.className,
    )
  }
}

/** Group for the card's actions. */
@Component({
  selector: 'div[mol-kpi-card-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class KpiCardActions extends KpiCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Primary metric value. */
@Component({
  selector: 'div[mol-kpi-card-value]',
  standalone: true,
  inputs: ['className', 'dataMolId', 'emphasizeValue'],
  template: '<ng-content></ng-content>',
})
export class KpiCardValue extends KpiCardRegion {
  /** Render the primary value in extrabold weight. */
  emphasizeValue?: boolean

  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.cn(cm.textSize('3xl'), cm.fontWeight(this.emphasizeValue ? 'extrabold' : 'bold')),
      this.className,
    )
  }
}

/** Footer row for trend and supporting text. */
@Component({
  selector: 'div[mol-kpi-card-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class KpiCardFooter extends KpiCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Supporting text for the metric. */
@Component({
  selector: 'span[mol-kpi-card-subtitle]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  template: '<ng-content></ng-content>',
})
export class KpiCardSubtitle extends KpiCardRegion {
  /** @inheritdoc */
  protected classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

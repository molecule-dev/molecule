/**
 * Angular composable sub-components for {@link NewsletterSignup}: title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import { Component } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Form heading for {@link NewsletterSignup}. */
@Component({
  selector: 'h4[mol-newsletter-signup-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NewsletterSignupTitle {
  /** Extra classes on the heading. */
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
   * Computes the heading's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('semibold'), this.className)
  }
}

/** Supporting description copy for {@link NewsletterSignup}. */
@Component({
  selector: 'p[mol-newsletter-signup-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NewsletterSignupDescription {
  /** Extra classes on the paragraph. */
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
   * Computes the description's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.className)
  }
}

/** Subscription error alert for {@link NewsletterSignup}. */
@Component({
  selector: 'p[mol-newsletter-signup-error]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    role: 'alert',
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NewsletterSignupError {
  /** Extra classes on the error paragraph. */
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
   * Computes the error paragraph's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.className)
  }
}

/** Success state container for {@link NewsletterSignup}. */
@Component({
  selector: 'div[mol-newsletter-signup-success]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[attr.class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NewsletterSignupSuccess {
  /** Extra classes on the success container. */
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
   * Computes the success container's class list (or null when empty).
   * @returns The class string or null.
   */
  classes(): string | null {
    return this.cm().cn(this.className) || null
  }
}

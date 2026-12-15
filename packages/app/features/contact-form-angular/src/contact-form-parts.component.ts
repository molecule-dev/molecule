/**
 * Angular composable sub-components for {@link ContactForm}: header, title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import { Component } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Header region for {@link ContactForm}. */
@Component({
  selector: 'header[mol-contact-form-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ContactFormHeader {
  /** Extra classes on the header element. */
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
   * Computes the header's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(1), this.className)
  }
}

/** Form heading for {@link ContactForm}. */
@Component({
  selector: 'h3[mol-contact-form-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ContactFormTitle {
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
    return this.cm().cn(this.cm().textSize('lg'), this.cm().fontWeight('semibold'), this.className)
  }
}

/** Supporting description copy for {@link ContactForm}. */
@Component({
  selector: 'p[mol-contact-form-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ContactFormDescription {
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

/** Submission error alert for {@link ContactForm}. */
@Component({
  selector: 'p[mol-contact-form-error]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    role: 'alert',
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ContactFormError {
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

/** Success state container for {@link ContactForm}. */
@Component({
  selector: 'div[mol-contact-form-success]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[attr.class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ContactFormSuccess {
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

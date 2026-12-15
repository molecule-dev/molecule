/**
 * Angular composable sub-components for {@link ChatbotTester}: bot-picker bar,
 * empty-state region, and error alert region.
 *
 * @module
 */

import { Component } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Top bar container for bot-selection controls in {@link ChatbotTester}. */
@Component({
  selector: 'div[mol-chatbot-tester-bot-bar]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ChatbotTesterBotBar {
  /** Extra classes on the bot bar container. */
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
   * Computes the bot bar's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center' }),
      this.cm().sp('px', 6),
      this.cm().sp('py', 3),
      this.cm().chatbotTesterBotBar,
      this.className,
    )
  }
}

/** Centered empty-state region for {@link ChatbotTester}. */
@Component({
  selector: 'div[mol-chatbot-tester-empty-state]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ChatbotTesterEmptyState {
  /** Extra classes on the empty-state wrapper. */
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
   * Computes the empty-state wrapper's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex1,
      this.cm().flex({ align: 'center', justify: 'center' }),
      this.className,
    )
  }
}

/** Error alert region for {@link ChatbotTester}. */
@Component({
  selector: 'p[mol-chatbot-tester-error]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    role: 'alert',
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class ChatbotTesterError {
  /** Extra classes on the alert paragraph. */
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
   * Computes the error alert's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().textSize('sm'),
      this.cm().sp('px', 6),
      this.cm().sp('py', 2),
      this.cm().textError,
      this.className,
    )
  }
}

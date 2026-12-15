/**
 * Angular composable sub-components for {@link NoteCard}: title, body, footer,
 * meta, and actions.
 *
 * @module
 */

import { Component } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Title heading for composing a {@link NoteCard}. */
@Component({
  selector: 'h3[mol-note-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NoteCardTitle {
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
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('bold'), this.className)
  }
}

/** Pre-wrapped body region for composing a {@link NoteCard}. */
@Component({
  selector: 'div[mol-note-card-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
    '[style.white-space]': "'pre-wrap'",
  },
  template: `<ng-content></ng-content>`,
})
export class NoteCardBody {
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
   * Computes the body container's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.className)
  }
}

/** Footer row for composing a {@link NoteCard}. */
@Component({
  selector: 'footer[mol-note-card-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NoteCardFooter {
  /** Extra classes on the footer. */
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
   * Computes the footer row's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', justify: 'between', gap: 'sm' }),
      this.className,
    )
  }
}

/** Compact metadata label for composing a {@link NoteCardFooter}. */
@Component({
  selector: 'span[mol-note-card-meta]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NoteCardMeta {
  /** Extra classes on the metadata span. */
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
   * Computes the metadata span's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('xs'), this.className)
  }
}

/** Interactive actions container positioned above a clickable {@link NoteCard}'s overlay button. */
@Component({
  selector: 'div[mol-note-card-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class NoteCardActions {
  /** Extra classes on the actions wrapper. */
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
   * Computes the actions wrapper's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().position('relative'), this.className)
  }
}

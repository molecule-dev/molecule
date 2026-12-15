/**
 * MessageList component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, ElementRef, inject, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContent,
  placeContentBefore,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { MessageBubble } from './message-bubble.component.js'
import { hasText, isTemplate, textOf } from './nodes.js'
import type { MessageData } from './types.js'

/**
 * MessageList component.
 *
 * Vertical list of `<article mol-message-bubble>`s with optional date
 * separators. React's root is the `<div>` when it has messages and the bare
 * `emptyState` when the list is empty, so everything the host holds (the empty
 * state's capture and the `<div>`) renders in the host's place and the host
 * itself leaves the page, React's exact fragment DOM. The
 * empty state is text, an `ng-template`, or projected `[slot=emptyState]`
 * content; a date separator is an `ng-template` receiving the message as
 * `$implicit` / `a0` and its index as `a1`.
 */
@Component({
  selector: 'mol-message-list',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet, MessageBubble],
  inputs: [
    'children',
    'messages',
    'selfAuthorId',
    'renderDateSeparator',
    'emptyState',
    'className',
  ],
  // prettier-ignore
  template: `<span #empty>@if (emptyTemplate(); as emptyTpl) {<ng-container [ngTemplateOutlet]="emptyTpl" />}@else if (hasText(emptyState)) {{{ textOf(emptyState) }}}<ng-content select="[slot=emptyState]"></ng-content></span><div #list [class]="listClasses()">@for (message of messages ?? []; track message.id) {<div [class]="rowClasses()">@if (separatorTemplate(); as separatorTpl) {<ng-container [ngTemplateOutlet]="separatorTpl" [ngTemplateOutletContext]="separatorContext(message, $index)" />}<article mol-message-bubble [message]="message" [isSelf]="message.author.id === selfAuthorId"></article></div>}<span #defaultContent><ng-content></ng-content>@if (childrenTemplate(); as childrenTpl) {<ng-container [ngTemplateOutlet]="childrenTpl" />}@else if (hasText(children)) {{{ textOf(children) }}}</span></div>`,
})
export class MessageList {
  /** Composable children rendered inside the message list container. */
  children?: TemplateRef<unknown> | string | null
  /** The messages to render, in order. */
  messages?: MessageData[] = []
  /** When provided, viewer-authored messages flip alignment to the right. */
  selfAuthorId?: string
  /** Optional date separator renderer (React's render prop), as an `ng-template`. */
  renderDateSeparator?: TemplateRef<unknown> | null
  /** Empty-state content when `messages` is empty: text, an `ng-template`, or projected content. */
  emptyState?: TemplateRef<unknown> | string | null
  /** Extra classes. */
  className?: string

  /** The projected empty-state capture point (its content renders in its place, and it leaves the page). */
  @ViewChild('empty') private empty?: ElementRef<HTMLElement>
  /** The feed wrapper (detached while the empty state renders instead). */
  @ViewChild('list') private list?: ElementRef<HTMLElement>
  /** The projected default children capture wrapper. */
  @ViewChild('defaultContent') private defaultContent?: ElementRef<HTMLElement>

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    // React's root is the `<div>`, or the bare empty state: the host's content renders in
    // the host's place and the host itself leaves the page.
    usePlacement((hasContent) => this.reconcile(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The wrapper's class list (React's `cm.cn(cm.stack(3), className)`).
   * @returns The class string.
   */
  listClasses(): string {
    return this.cm().cn(this.cm().stack(3), this.className)
  }

  /**
   * One row's class (`cm.stack(2)`).
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().stack(2)
  }

  /**
   * The children input as a template, when one was passed.
   * @returns The template, or null.
   */
  childrenTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.children) ? this.children : null
  }

  /**
   * The empty state as a template input, when one was passed.
   * @returns The template, or null.
   */
  emptyTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.emptyState) ? this.emptyState : null
  }

  /**
   * The date separator template, when one was passed.
   * @returns The template, or null.
   */
  separatorTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.renderDateSeparator) ? this.renderDateSeparator : null
  }

  /**
   * The context a separator template receives: the message as `$implicit` / `a0`
   * and its index as `a1` (React's `renderDateSeparator(message, i)`).
   *
   * @param message - The row's message.
   * @param index - The row's index.
   * @returns The template context.
   */
  separatorContext(message: MessageData, index: number): Record<string, unknown> {
    return { $implicit: message, a0: message, a1: index, a2: undefined }
  }

  /**
   * Whether a value renders plain text.
   * @param value - The value.
   * @returns True when it is text.
   */
  hasText(value: unknown): boolean {
    return hasText(value)
  }

  /**
   * The text a value renders.
   * @param value - The value.
   * @returns The text, or `''` for a template.
   */
  textOf(value: unknown): string {
    return isTemplate(value) ? '' : textOf(value)
  }

  /**
   * Applies React's condition: with no messages and an empty state, the empty
   * state renders bare and the list wrapper disappears; otherwise the wrapper
   * renders and the empty state is dropped.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private reconcile(hasContent: SlotReader): void {
    const host = this.host.nativeElement
    const empty = this.empty?.nativeElement
    const list = this.list?.nativeElement
    const content = this.defaultContent?.nativeElement
    const composed = hasContent(content)
    const hasEmpty =
      !composed &&
      (this.messages?.length ?? 0) === 0 &&
      (isTemplate(this.emptyState) || hasText(this.emptyState) || hasContent(empty))
    if (hasEmpty) {
      // The capture's content renders exactly where the capture stood, and the capture
      // itself leaves the page.
      placeContentBefore(empty, empty)
    } else {
      // Back inside the capture, so it leaves the page with it.
      placeContent(empty, null)
    }
    setElementPresent(empty, false)
    setElementPresent(list, !hasEmpty)
    setElementPresent(content, false)
    placeContentBefore(content, content)
    // React's root is the fragment: everything renders in the host's place, and the host
    // itself leaves the page.
    placeContentBefore(host, host)
    setElementPresent(host, false)
  }
}

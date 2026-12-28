/**
 * MarginNotes component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import {
  type AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  inject,
  type OnChanges,
  type OnDestroy,
  type OnInit,
  signal,
  type SimpleChanges,
  type TemplateRef,
} from '@angular/core'

import { useTranslation } from '@molecule/app-angular'
import { toStyleProps } from '@molecule/app-inline-style-dom'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { asTemplate, Icon, styleText, Switch, WebHoverDirective } from '@molecule/app-ui-angular'

import { buildRows, defaultShownKinds } from './rows.js'
import type { MarginNote, MarginNotesBlock, MarginNotesProps, MarginNotesRow } from './types.js'

/** Where a phone reader's "current section" is read: this fraction down the viewport. */
const READING_LINE = 0.35

/** Where a note is shown: the desktop notes column, or the phone bar's panel. */
type NotePlacement = 'gutter' | 'panel'

/** Where a switch group is shown: above the text, or in the phone bar. */
type SwitchPlacement = 'side' | 'bar'

/**
 * A plain-text node value, or null when the value is not text.
 *
 * @param value - The node value.
 * @returns The text to render, or null.
 */
const textOf = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : null

/**
 * Long-form text with notes beside each paragraph.
 *
 * Desktop: a prose column and, to its right, a narrower notes column; each
 * note lines up with the block(s) it belongs to and appears once. Phone: the
 * notes column disappears and a bar fixed to the bottom shows the notes for
 * the section being read (a noted block's pin button pins its notes, a second
 * press lets go), with the kind switches in the bar. Every default — which
 * kinds show, which surface a width gets — is decided in the first render and
 * by CSS, so server-rendered or prerendered HTML is right before any JavaScript
 * runs.
 *
 * The host IS React's root `<div>` (`div[mol-margin-notes]`): same classes,
 * same inline style, same `data-mol-id`. Node-valued props are `TemplateRef`
 * inputs (or plain text) rendered into the block and note wrappers.
 *
 * This is the Angular counterpart of `@molecule/app-margin-notes-react`.
 */
@Component({
  selector: 'div[mol-margin-notes]',
  standalone: true,
  imports: [NgTemplateOutlet, Icon, Switch, WebHoverDirective],
  inputs: [
    'blocks',
    'notes',
    'kinds',
    'markLabel',
    'measure',
    'gutterWidth',
    'align',
    'shownKinds',
    'onShownKindsChange',
    'className',
    'style',
    'webStyle',
  ],
  host: {
    '[class]': 'classes()',
    '[style]': 'hostStyleMap()',
    'data-mol-id': 'margin-notes',
    '[attr.data-has-notes]': "hasNotes() ? 'true' : 'false'",
    '[attr.data-align]': "align === 'first-target' ? 'first-target' : null",
  },
  // prettier-ignore
  template: `@if (hasNotes() && kindsCount() > 0) {<div [class]="sideSwitchesClasses()"><ng-container [ngTemplateOutlet]="switchesTpl" [ngTemplateOutletContext]="{ placement: 'side' }"></ng-container></div>}<div [class]="textClasses()">@for (row of rows(); track row.id) {<div [class]="rowClasses()" [attr.data-mol-id]="'margin-notes-row-' + row.id"><div [class]="cm().flex1" [style]="blockColumnStyle()">@for (block of row.blocks; track block.id) {<div [attr.id]="block.id" [attr.data-mol-id]="'margin-notes-block-' + block.id" [attr.data-block-marked]="block.marked ? 'true' : null" [attr.data-block-pinned]="pinnedBlock() === block.id ? 'true' : null" [molHover]="isInteractive(block)" (molHoverEnter)="activateBlock(block)" (molHoverLeave)="clearBlock()" (click)="onBlockClick(block, $event)" (focusin)="activateBlock(block)" (focusout)="clearBlock()" [class]="blockClasses(block)">@if (block.marked) {<span [attr.role]="markNamed() ? 'img' : null" [attr.aria-label]="markNamed() ? markLabel : null" [attr.aria-hidden]="markNamed() ? null : 'true'" [attr.data-mol-id]="'margin-notes-mark-' + block.id" [class]="markClasses()" [style]="markStyle()"></span>}@if (templateOf(block.content); as contentTpl) {<ng-container [ngTemplateOutlet]="contentTpl"></ng-container>} @else if (textOf(block.content) !== null) {{{ textOf(block.content) }}}@if (isInteractive(block)) {<div [class]="pinRowClasses()"><button type="button" [attr.aria-pressed]="pinnedBlock() === block.id ? 'true' : 'false'" [attr.aria-label]="pinLabel()" [attr.data-mol-id]="'margin-notes-pin-' + block.id" (click)="togglePin(block.id)" [class]="pinButtonClasses()"><svg mol-icon-root [name]="'pin'" [size]="16" [ariaHidden]="'true'"></svg></button></div>}</div>}</div>@if (hasNotes()) {<div [class]="gutterClasses()" [style]="gutterStyle(row)" [attr.aria-label]="notesLabel()" role="complementary">@for (note of orderedGutterNotes(row); track note.id) {<ng-container [ngTemplateOutlet]="noteTpl" [ngTemplateOutletContext]="{ note: note, where: 'gutter' }"></ng-container>}</div>}</div>}</div><ng-content></ng-content>@if (hasNotes()) {<div [class]="cm().hiddenFrom('md')" [style]="spacerStyle()" aria-hidden="true"></div><div [class]="barClasses()" [style]="barStyle()" data-mol-id="margin-notes-bar"><div role="region" aria-live="polite" [attr.aria-label]="panelLabel()" [style]="panelStyle()" data-mol-id="margin-notes-panel">@for (note of panelNotes(); track note.id) {<ng-container [ngTemplateOutlet]="noteTpl" [ngTemplateOutletContext]="{ note: note, where: 'panel' }"></ng-container>}@if (pinnedBlock()) {<button type="button" (click)="unpin()" [class]="dismissClasses()" data-mol-id="margin-notes-dismiss">{{ dismissLabel() }}</button>}</div><ng-container [ngTemplateOutlet]="switchesTpl" [ngTemplateOutletContext]="{ placement: 'bar' }"></ng-container></div>}<ng-template #switchesTpl let-placement="placement">@if (kindsCount() > 0) {<div role="group" [attr.aria-label]="togglesLabel()" [class]="switchesClasses(placement)" [attr.data-mol-id]="'margin-notes-switches-' + placement">@for (kind of kinds; track kind.id) {<mol-switch [label]="kind.label" [checked]="isKindShown(kind.id)" (change)="onSwitchChange(kind.id, $event)" [attr.data-mol-id]="'margin-notes-switch-' + placement + '-' + kind.id"></mol-switch>}</div>}</ng-template><ng-template #noteTpl let-note="note" let-where="where"><aside [attr.hidden]="hiddenFor(note, where)" [attr.tabindex]="where === 'gutter' ? 0 : -1" [attr.data-note-kind]="note.kind" [attr.data-note-emphasis]="isEmphasised(note) ? 'true' : null" [attr.data-mol-id]="'margin-note-' + where + '-' + note.id" [style]="noteStyle(note, where)" [molHover]="where === 'gutter'" (molHoverEnter)="activateNote(note, where)" (molHoverLeave)="clearNote()" (focusin)="activateNote(note, where)" (focusout)="clearNote()" [class]="noteClasses(note)">@if (templateOf(note.content); as noteTplContent) {<ng-container [ngTemplateOutlet]="noteTplContent"></ng-container>} @else if (textOf(note.content) !== null) {{{ textOf(note.content) }}}</aside></ng-template>`,
})
export class MarginNotes implements OnChanges, OnInit, AfterViewInit, OnDestroy {
  /** The text, in reading order. */
  blocks: MarginNotesBlock[] = []
  /** Every note the blocks refer to. */
  notes: MarginNote[] = []
  /** The note kinds, in the order their switches appear. */
  kinds: MarginNotesProps['kinds'] = []
  /**
   * Accessible name of the margin mark, already translated. Without it (or with
   * a blank one) the mark is decorative and hidden from assistive technology —
   * a margin mark carries no meaning on its own.
   */
  markLabel?: string
  /** Width of the prose column (defaults to `'38rem'` at read time). */
  measure?: string
  /** Width of the notes column (defaults to `'18rem'` at read time). */
  gutterWidth?: string
  /** Desktop gutter alignment strategy (`'row'` or `'first-target'`). */
  align?: 'row' | 'first-target'
  /** Controlled: the ids of the kinds currently shown. */
  shownKinds?: string[]
  /** Called with the new list of shown kind ids whenever the reader flips a switch. */
  onShownKindsChange?: (shown: string[]) => void
  /** Extra classes on the outer wrapper. */
  className?: string
  /**
   * Inline style for the outer wrapper (React's camelCase style object). Its
   * `coverImage` (an image URI) paints the image behind the wrapper, centred and
   * sized to cover it.
   */
  style?: Record<string, string | number | undefined>
  /**
   * Web-only inline style for the outer wrapper (React's `webStyle`), applied
   * after `style`. The notes layout's own max width still wins.
   */
  webStyle?: Record<string, string | number | undefined>

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch.
   */
  private readonly i18n = useTranslation()
  /** The component host (React's root element). */
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)
  /** Change detector used to settle post-view first-target note measurements. */
  private readonly cdr = inject(ChangeDetectorRef)
  /** Bumped when the blocks or the notes change: a new document is read and aligned afresh. */
  private readonly documentTick = signal(0)
  /** Bumped once per animation frame in which the document scrolled or the viewport was resized. */
  private readonly scrollTick = signal(0)
  /** Bumped once per animation frame that followed a resize, which also realigns the notes. */
  private readonly resizeTick = signal(0)
  /** Bumped when first-target visibility or post-view DOM measurements change. */
  private readonly alignTick = signal(0)
  /** The frame a queued read of the viewport waits for, or 0 when none is queued. */
  private frame = 0
  /** Whether the viewport was resized since the last read. */
  private resized = false
  /** Set on destroy so pending font-ready callbacks do not fire after teardown. */
  private destroyed = false
  /**
   * Each row's note offset with the document and the viewport size it was
   * measured for, by row id.
   */
  private readonly offsets = new Map<
    string,
    { document: number; resize: number; offset: number | undefined }
  >()
  /** Cached per-row first-target alignment results keyed by row id. */
  private readonly firstTargetCache = new Map<
    string,
    {
      key: string
      rowOffset: number | undefined
      perNoteOffsets: Map<string, number>
      order: string[] | undefined
    }
  >()

  /** The reader's own switch state (React's `useState(() => defaultShownKinds(kinds))`). */
  private readonly ownShown = signal<string[]>([])
  /** The block whose notes are emphasised (hover/focus). */
  private readonly activeBlock = signal<string | null>(null)
  /** The note whose blocks are tinted (hover/focus). */
  private readonly activeNote = signal<string | null>(null)
  /** The block the reader pinned, if any. */
  private readonly pinnedBlock = signal<string | null>(null)

  /** Seeds the switch state from the kinds, as React's initializer does. */
  ngOnInit(): void {
    this.ownShown.set(defaultShownKinds(this.kinds ?? []))
  }

  /**
   * Reads and aligns a new document, as React's observer does when its rows
   * change (its effect depends on them).
   * @param changes - The changed inputs.
   */
  ngOnChanges(changes: SimpleChanges): void {
    if (
      'blocks' in changes ||
      'notes' in changes ||
      'align' in changes ||
      'shownKinds' in changes
    ) {
      this.documentTick.update((value) => value + 1)
    }
  }

  /**
   * Follows every scroll in the document, a nested scroller's included, and
   * every resize.
   */
  ngAfterViewInit(): void {
    if (typeof window === 'undefined') return
    window.addEventListener('scroll', this.onScroll, { capture: true, passive: true })
    window.addEventListener('resize', this.onResize)
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!this.destroyed) this.onResize()
      })
    }
    if (this.align === 'first-target') {
      void Promise.resolve().then(() => {
        if (this.destroyed) return
        this.alignTick.update((value) => value + 1)
        this.cdr.detectChanges()
      })
    }
  }

  /** Removes the listeners and the queued read. */
  ngOnDestroy(): void {
    this.destroyed = true
    if (typeof window === 'undefined') return
    window.removeEventListener('scroll', this.onScroll, true)
    window.removeEventListener('resize', this.onResize)
    if (this.frame) window.cancelAnimationFrame(this.frame)
  }

  /** Queues one read of the viewport, so a frame of scroll events is read once. */
  private readonly onScroll = (): void => {
    if (!this.frame) this.frame = window.requestAnimationFrame(this.readViewport)
  }

  /** Queues the read of a resize, which realigns the notes too. */
  private readonly onResize = (): void => {
    this.resized = true
    this.onScroll()
  }

  /**
   * Reads the viewport for its frame, exactly as React's `useReadingPosition`
   * does: a resize realigns the notes (the viewport's size is what a note was
   * aligned to), and a scroll or a resize re-reads the section being read.
   */
  private readonly readViewport = (): void => {
    this.frame = 0
    if (this.resized) {
      this.resized = false
      this.resizeTick.update((value) => value + 1)
    }
    this.scrollTick.update((value) => value + 1)
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The translated pin label.
   * @returns The label.
   */
  pinLabel(): string {
    return this.i18n.t('marginNotes.aria.pin', undefined, {
      defaultValue: 'Pin the notes for this section',
    })
  }

  /**
   * The translated switch-group label.
   * @returns The label.
   */
  togglesLabel(): string {
    return this.i18n.t('marginNotes.aria.toggles', undefined, {
      defaultValue: 'Show or hide notes',
    })
  }

  /**
   * The translated notes-column label.
   * @returns The label.
   */
  notesLabel(): string {
    return this.i18n.t('marginNotes.aria.notes', undefined, { defaultValue: 'Notes' })
  }

  /**
   * The translated phone-panel label.
   * @returns The label.
   */
  panelLabel(): string {
    return this.i18n.t('marginNotes.aria.panel', undefined, {
      defaultValue: 'Notes for this section',
    })
  }

  /**
   * The translated dismiss label.
   * @returns The label.
   */
  dismissLabel(): string {
    return this.i18n.t('marginNotes.dismiss', undefined, { defaultValue: 'Hide notes' })
  }

  /**
   * The layout rows (React's `useMemo(() => buildRows(blocks, notes))`).
   * @returns The rows, in reading order.
   */
  rows(): MarginNotesRow[] {
    return buildRows(this.blocks ?? [], this.notes ?? [])
  }

  /**
   * Notes by id.
   * @returns The map.
   */
  notesById(): Map<string, MarginNote> {
    return new Map((this.notes ?? []).map((n) => [n.id, n]))
  }

  /**
   * Whether the document has any notes to show.
   * @returns True when at least one row carries a note.
   */
  hasNotes(): boolean {
    return this.rows().some((r) => r.notes.length > 0)
  }

  /**
   * The number of switchable kinds.
   * @returns The count.
   */
  kindsCount(): number {
    return (this.kinds ?? []).length
  }

  /**
   * The ids of the kinds currently shown (controlled or own).
   * @returns The ids.
   */
  private shown(): string[] {
    return this.shownKinds ?? this.ownShown()
  }

  /**
   * Whether a kind's switch reads on.
   * @param id - The kind id.
   * @returns True when shown.
   */
  isKindShown(id: string): boolean {
    return this.shown().includes(id)
  }

  /**
   * The switchable kind ids.
   * @returns The set.
   */
  private switchable(): Set<string> {
    return new Set((this.kinds ?? []).map((k) => k.id))
  }

  /**
   * Whether a note is shown (its kind is not switchable, or its switch is on).
   * @param note - The note.
   * @returns True when shown.
   */
  private isShown(note: MarginNote): boolean {
    return !this.switchable().has(note.kind) || this.shown().includes(note.kind)
  }

  /**
   * Records a switch flip (React's `setShown`).
   * @param kind - The kind id.
   * @param on - Whether it is now on.
   */
  private setShown(kind: string, on: boolean): void {
    const next = on ? [...new Set([...this.shown(), kind])] : this.shown().filter((k) => k !== kind)
    if (this.shownKinds === undefined) this.ownShown.set(next)
    this.alignTick.update((value) => value + 1)
    this.onShownKindsChange?.(next)
  }

  /**
   * Handles a switch's genuine native `change` event.
   * @param kind - The kind id.
   * @param event - The event.
   */
  onSwitchChange(kind: string, event: Event): void {
    const target = event.target
    if (target && 'checked' in target && typeof target.checked === 'boolean') {
      this.setShown(kind, target.checked)
    }
  }

  /**
   * The note ids of the block the reader is hovering/focusing.
   * @returns The set.
   */
  private activeBlockNotes(): Set<string> {
    const id = this.activeBlock()
    const b = id ? (this.blocks ?? []).find((x) => x.id === id) : undefined
    return new Set(b?.noteIds ?? [])
  }

  /**
   * Marks a block as active on hover or focus when it has notes.
   * @param block - The block.
   */
  activateBlock(block: MarginNotesBlock): void {
    if (!this.isInteractive(block)) return
    this.activeBlock.set(block.id)
  }

  /** Clears the hovered or focused block. */
  clearBlock(): void {
    this.activeBlock.set(null)
  }

  /**
   * Marks a gutter note as active on hover or focus.
   * @param note - The note.
   * @param where - Which surface renders it.
   */
  activateNote(note: MarginNote, where: NotePlacement): void {
    if (where !== 'gutter') return
    this.activeNote.set(note.id)
  }

  /** Clears the hovered or focused note. */
  clearNote(): void {
    this.activeNote.set(null)
  }

  /**
   * The block wrapping element this component rendered, found inside its host.
   * Two documents on a page can repeat block ids, and a lookup by id in the whole
   * document answers with the first one's.
   * @param id - The block id.
   * @returns The element, or null.
   */
  private blockElement(id: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(
      `[data-mol-id="margin-notes-block-${id}"]`,
    )
  }

  /**
   * The row element, found inside this component's host.
   * @param id - The row id.
   * @returns The element, or null.
   */
  private rowElement(id: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(
      `[data-mol-id="margin-notes-row-${id}"]`,
    )
  }

  /**
   * The first row that carries notes (React's `firstWithNotes`).
   * @returns The row id, or null.
   */
  private firstWithNotes(): string | null {
    return this.rows().find((r) => r.noteIds.length > 0)?.id ?? null
  }

  /**
   * The section being read: the last row whose top is at or above the reading
   * line (tracking unnoted rows when real layout exists so scrolling into an
   * unnoted section clears the phone panel).
   * @returns The row id.
   */
  readingRow(): string | null {
    void this.scrollTick()
    void this.documentTick()
    if (!this.hasNotes() || typeof window === 'undefined') return this.firstWithNotes()
    const line = window.innerHeight * READING_LINE
    const rows = this.rows()
    let hasRealLayout = false
    const rects = new Map<string, DOMRect>()
    for (const row of rows) {
      const el = this.rowElement(row.id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      rects.set(row.id, r)
      if (r.top !== 0 || r.height > 0) hasRealLayout = true
    }
    let current: string | null = null
    for (const row of rows) {
      const r = rects.get(row.id)
      if (!r) continue
      if (r.top > line) break
      if (hasRealLayout || row.noteIds.length > 0) current = row.id
    }
    return current ?? this.firstWithNotes()
  }

  /**
   * The note ids the phone panel shows.
   * @returns The ids.
   */
  private panelNoteIds(): string[] {
    const pinned = this.pinnedBlock()
    if (pinned) return (this.blocks ?? []).find((b) => b.id === pinned)?.noteIds ?? []
    const ids = this.rows().find((r) => r.id === this.readingRow())?.noteIds ?? []
    const byId = this.notesById()
    const tapOnly = this.tapOnly()
    // A tap kind follows the reader too once its switch is ON.
    return ids.filter((id) => {
      const note = byId.get(id)
      return !!note && (!tapOnly.has(note.kind) || this.isShown(note))
    })
  }

  /**
   * The ids of the kinds that reach the panel only through a pin.
   * @returns The set.
   */
  private tapOnly(): Set<string> {
    return new Set((this.kinds ?? []).filter((k) => k.panel === 'tap').map((k) => k.id))
  }

  /**
   * Whether the phone panel shows a note (a pin reveals tap-kind notes).
   * @param note - The note.
   * @returns True when shown.
   */
  private inPanel(note: MarginNote): boolean {
    return this.isShown(note) || (this.pinnedBlock() !== null && this.tapOnly().has(note.kind))
  }

  /**
   * The notes the phone panel renders.
   * @returns The notes.
   */
  panelNotes(): MarginNote[] {
    const byId = this.notesById()
    return this.panelNoteIds()
      .map((id) => byId.get(id))
      .filter((n): n is MarginNote => !!n && this.inPanel(n))
  }

  /**
   * Whether a note is emphasised by the current hover/focus.
   * @param note - The note.
   * @returns True when emphasised.
   */
  isEmphasised(note: MarginNote): boolean {
    return this.activeBlockNotes().has(note.id) || this.activeNote() === note.id
  }

  /**
   * The note's hidden state (React's `hidden` attribute).
   * @param note - The note.
   * @param where - Which surface renders it.
   * @returns `''` when hidden, null otherwise.
   */
  hiddenFor(note: MarginNote, where: NotePlacement): '' | null {
    const hidden = where === 'panel' ? !this.inPanel(note) : !this.isShown(note)
    return hidden ? '' : null
  }

  /**
   * Whether a block is interactive (it refers to at least one note).
   * @param block - The block.
   * @returns True when it carries note ids.
   */
  isInteractive(block: MarginNotesBlock): boolean {
    return (block.noteIds ?? []).length > 0
  }

  /**
   * Toggles a block's pin (a second press lets go).
   * @param id - The block id.
   */
  togglePin(id: string): void {
    this.pinnedBlock.set(this.pinnedBlock() === id ? null : id)
  }

  /**
   * Toggles a block's pin when tapped directly on a phone, ignoring clicks on
   * inner interactive elements, active text selections, and desktop viewports.
   * @param block - The block.
   * @param event - The click event.
   */
  onBlockClick(block: MarginNotesBlock, event: MouseEvent): void {
    if (!this.isInteractive(block)) return
    const target =
      typeof Element !== 'undefined' && event.target instanceof Element ? event.target : null
    if (target?.closest('a, button, input, select, textarea, label, summary')) return
    if (typeof window !== 'undefined') {
      if (window.getSelection?.()?.toString()) return
      if (window.matchMedia?.('(min-width: 768px)')?.matches) return
    }
    this.togglePin(block.id)
  }

  /** Clears the pin. */
  unpin(): void {
    this.pinnedBlock.set(null)
  }

  /**
   * A node value as a template, when it is one.
   * @param value - The node value.
   * @returns The template, or null.
   */
  templateOf(value: unknown): TemplateRef<unknown> | null {
    return asTemplate(value)
  }

  /**
   * A node value as plain text, when it is text.
   * @param value - The node value.
   * @returns The text, or null.
   */
  textOf(value: unknown): string | null {
    return textOf(value)
  }

  /**
   * How far a row's notes sit below the row's top, so the first note lines up
   * with the first line of the block the row opens with: the block this
   * component rendered (React's `alignGutter`). Measured when the row renders
   * for a new document or after a resize, as React measures then, and kept
   * until the next one.
   * @param row - The row.
   * @returns The offset in pixels, or undefined when the notes need none.
   */
  private noteOffset(row: MarginNotesRow): number | undefined {
    const document = this.documentTick()
    const resize = this.resizeTick()
    const known = this.offsets.get(row.id)
    if (known && known.document === document && known.resize === resize) return known.offset
    const offset = this.measureOffset(row)
    this.offsets.set(row.id, { document, resize, offset })
    return offset
  }

  /**
   * Whether `node` has a direct non-whitespace text node child.
   * @param node - The element to inspect.
   * @returns True when direct text is present.
   */
  private hasDirectText(node: Element): boolean {
    return Array.from(node.childNodes).some(
      (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
    )
  }

  /**
   * Whether `child` is a decorative marker, hidden element, or mobile pin control/wrapper.
   * @param child - Candidate child element.
   * @param depth - Recursion depth for nested wrappers.
   * @returns True when the child should be skipped for content alignment.
   */
  private isIgnoredContentChild(child: Element, depth = 0): boolean {
    if (child.getAttribute('aria-hidden') === 'true' || child.hasAttribute('hidden')) return true
    const molId = child.getAttribute('data-mol-id')
    if (molId?.startsWith('margin-notes-mark-') || molId?.startsWith('margin-notes-pin-'))
      return true
    if (child.hasAttribute('data-mn-mark') || child.hasAttribute('data-mn-pin')) return true
    if ('style' in child) {
      const style = (child as HTMLElement).style
      if (
        style?.position === 'absolute' ||
        style?.display === 'none' ||
        style?.visibility === 'hidden'
      ) {
        return true
      }
    }
    const view = child.ownerDocument?.defaultView
    if (view && typeof view.getComputedStyle === 'function') {
      const computed = view.getComputedStyle(child)
      if (computed.display === 'none' || computed.visibility === 'hidden') return true
    }
    if (
      depth < 64 &&
      !this.hasDirectText(child) &&
      child.children.length > 0 &&
      Array.from(child.children).every((grandChild) =>
        this.isIgnoredContentChild(grandChild, depth + 1),
      )
    ) {
      return true
    }
    return false
  }

  /**
   * Walks `container.childNodes` in DOM order to find the first visible flow
   * element, returning `null` if non-whitespace leading text appears first.
   * @param container - The container element to scan.
   * @returns The first visible child element, or null.
   */
  private firstVisibleContentChild(container: HTMLElement): HTMLElement | null {
    for (const node of Array.from(container.childNodes)) {
      if (node.nodeType === 3) {
        if ((node.nodeValue ?? '').trim().length > 0) return null
        continue
      }
      if (node.nodeType === 1 && node instanceof HTMLElement) {
        if (this.isIgnoredContentChild(node)) continue
        return node
      }
    }
    return null
  }

  /**
   * Finds the first non-mark, non-pin visible content element inside a block wrapper.
   * @param blockEl - The block wrapper element.
   * @returns The inner content element to measure.
   */
  private firstContentOf(blockEl: HTMLElement): HTMLElement {
    let first: HTMLElement = blockEl
    for (let depth = 0; depth < 64; depth++) {
      const next = this.firstVisibleContentChild(first)
      if (!next) break
      first = next
      const tag = next.tagName.toUpperCase()
      if (tag !== 'DIV' && tag !== 'SPAN') break
    }
    return first
  }

  /**
   * Parses a non-negative CSS pixel or rem length token into pixels.
   * @param raw - Computed CSS gap value.
   * @param rootFontSize - Root document font size in pixels.
   * @returns Parsed pixel length, or null when unset.
   */
  private parseCssPx(raw: string | undefined, rootFontSize: number): number | null {
    const token = (raw ?? '').trim().split(/\s+/)[0] ?? ''
    if (!token || token === 'normal') return null
    if (token === '0') return 0
    if (token.endsWith('px')) {
      const n = parseFloat(token)
      return Number.isFinite(n) && n >= 0 ? n : null
    }
    if (token.endsWith('rem')) {
      const n = parseFloat(token)
      return Number.isFinite(n) && n >= 0 ? n * rootFontSize : null
    }
    return null
  }

  /**
   * Whether the current browser viewport is below the desktop breakpoint.
   * @returns True on phone viewports (`< 768px`).
   */
  private isPhoneViewport(): boolean {
    if (typeof window === 'undefined') return false
    if (window.innerWidth > 0 && window.innerWidth < 768) return true
    return Boolean(window.matchMedia?.('(max-width: 767px)')?.matches)
  }

  /**
   * Computes cached first-target alignment offsets and note order for a row.
   * @param row - The layout row.
   * @returns Row offset, per-note offsets, and optional reordered note ids.
   */
  private firstTargetForRow(row: MarginNotesRow): {
    rowOffset: number | undefined
    perNoteOffsets: Map<string, number>
    order: string[] | undefined
  } {
    const key = `${this.documentTick()}:${this.resizeTick()}:${this.alignTick()}:${this.shown().join(',')}`
    const cached = this.firstTargetCache.get(row.id)
    if (cached && cached.key === key) return cached

    const perNoteOffsets = new Map<string, number>()
    if (row.notes.length === 0 || !this.hasNotes() || this.isPhoneViewport()) {
      const empty = { key, rowOffset: undefined, perNoteOffsets, order: undefined }
      this.firstTargetCache.set(row.id, empty)
      return empty
    }

    const rowEl = this.rowElement(row.id)
    if (!rowEl) {
      const empty = { key, rowOffset: undefined, perNoteOffsets, order: undefined }
      this.firstTargetCache.set(row.id, empty)
      return empty
    }

    const visible: Array<{ note: MarginNote; homeIndex: number }> = []
    const hidden: MarginNote[] = []
    row.notes.forEach((note, homeIndex) => {
      if (this.isShown(note)) visible.push({ note, homeIndex })
      else hidden.push(note)
    })
    if (visible.length === 0) {
      const empty = { key, rowOffset: undefined, perNoteOffsets, order: undefined }
      this.firstTargetCache.set(row.id, empty)
      return empty
    }

    const rootFontSize =
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
        ? parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16
        : 16
    const gutterEl = rowEl.querySelector<HTMLElement>('[role="complementary"]')
    const gutterStyle =
      gutterEl && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(gutterEl)
        : null
    const cssGap = gutterStyle
      ? (this.parseCssPx(gutterStyle.rowGap, rootFontSize) ??
        this.parseCssPx(gutterStyle.gap, rootFontSize))
      : null
    const flexGap = cssGap ?? 0
    const minGap = cssGap !== null && cssGap > 0 ? cssGap : 12

    const rowTop = rowEl.getBoundingClientRect().top
    const measured = visible.map(({ note, homeIndex }) => {
      const targetBlock =
        row.blocks.find((b) => (b.noteIds ?? []).includes(note.id)) ?? row.blocks[0]
      const blockEl = targetBlock ? this.blockElement(targetBlock.id) : null
      const targetEl = blockEl ? this.firstContentOf(blockEl) : null
      const desired = targetEl
        ? Math.max(0, Math.round(targetEl.getBoundingClientRect().top - rowTop))
        : 0
      const noteEl = this.host.nativeElement.querySelector<HTMLElement>(
        `[data-mol-id="margin-note-gutter-${note.id}"]`,
      )
      const noteRect = noteEl?.getBoundingClientRect()
      const noteHeight = Math.max(0, Math.round((noteRect?.height || noteEl?.offsetHeight) ?? 0))
      return { note, homeIndex, desired, noteHeight }
    })

    measured.sort((a, b) => a.desired - b.desired || a.homeIndex - b.homeIndex)
    const order = measured.some((entry, idx) => entry.note.id !== visible[idx]!.note.id)
      ? [...measured.map((entry) => entry.note.id), ...hidden.map((n) => n.id)]
      : undefined

    let rowOffset: number | undefined
    let prevBottom: number | null = null
    for (const { note, desired, noteHeight } of measured) {
      if (prevBottom === null) {
        if (desired > 0) rowOffset = desired
        prevBottom = desired + noteHeight
      } else {
        const naturalTop = prevBottom + flexGap
        const minTop = prevBottom + minGap
        const placed = Math.max(desired, minTop)
        const extraMargin = Math.max(0, placed - naturalTop)
        if (extraMargin > 0) perNoteOffsets.set(note.id, extraMargin)
        prevBottom = placed + noteHeight
      }
    }

    const result = { key, rowOffset, perNoteOffsets, order }
    this.firstTargetCache.set(row.id, result)
    return result
  }

  /**
   * Gutter notes for a row, ordered by measured target top in `'first-target'` mode.
   * @param row - The row.
   * @returns The notes to render in the gutter.
   */
  orderedGutterNotes(row: MarginNotesRow): MarginNote[] {
    if (this.align !== 'first-target') return row.notes
    const order = this.firstTargetForRow(row).order
    if (!order || order.length === 0) return row.notes
    const byId = new Map(row.notes.map((n) => [n.id, n]))
    const ordered: MarginNote[] = []
    const seen = new Set<string>()
    for (const id of order) {
      const found = byId.get(id)
      if (found && !seen.has(id)) {
        seen.add(id)
        ordered.push(found)
      }
    }
    for (const note of row.notes) {
      if (!seen.has(note.id)) ordered.push(note)
    }
    return ordered
  }

  /**
   * Measures one row's note offset: its own registered block's first line
   * against the row's top.
   * @param row - The row.
   * @returns The offset in pixels, or undefined when the notes need none.
   */
  private measureOffset(row: MarginNotesRow): number | undefined {
    if (row.notes.length === 0 || !this.hasNotes()) return undefined
    const rowEl = this.rowElement(row.id)
    const blockEl = this.blockElement(row.blocks[0].id)
    if (!rowEl || !blockEl) return undefined
    const first = this.firstContentOf(blockEl)
    const top = first.getBoundingClientRect().top - rowEl.getBoundingClientRect().top
    const offset = Math.max(0, Math.round(top))
    return offset || undefined
  }

  /**
   * The host's class list (React's root classes).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().mxAuto, this.cm().w('full'), this.className)
  }

  /**
   * The host's max width (React's `containerStyle.maxWidth`).
   * @returns The CSS length.
   */
  maxWidth(): string {
    return this.hasNotes()
      ? `calc(${this.measure ?? '38rem'} + ${this.gutterWidth ?? '18rem'} + 2rem)`
      : (this.measure ?? '38rem')
  }

  /**
   * The host's inline style (React's `containerStyle`): the caller's React-shaped
   * `style` prop (its `coverImage` painted as the React element paints it), then
   * the element's `webStyle` (the web-only paint), then the computed max width,
   * as a style map Angular applies through the CSSOM (so
   * `calc(38rem + 18rem + 2rem)` serializes as `calc(58rem)`, exactly as React's
   * style object does).
   * @returns The style map.
   */
  hostStyleMap(): Record<string, string> {
    return toStyleProps({ ...this.style, ...this.webStyle, maxWidth: this.maxWidth() }) ?? {}
  }

  /**
   * The switches wrapper above the text.
   * @returns The class string.
   */
  sideSwitchesClasses(): string {
    return this.cm().cn(this.cm().hiddenBelow('md'), this.cm().sp('mb', 6))
  }

  /**
   * The text column.
   * @returns The class string.
   */
  textClasses(): string {
    return this.cm().cn(this.cm().textSize('xl'), this.cm().stack(0))
  }

  /**
   * One row.
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().flex({ direction: 'row', align: 'start', gap: 'xl' })
  }

  /**
   * The prose column of a row.
   * @returns The `style` attribute text.
   */
  blockColumnStyle(): string | null {
    return styleText({ maxWidth: this.measure ?? '38rem', minWidth: 0 })
  }

  /**
   * One block wrapper.
   * @param block - The block.
   * @returns The class string.
   */
  blockClasses(block: MarginNotesBlock): string {
    const tinted = !!this.activeNote() && (block.noteIds ?? []).includes(this.activeNote()!)
    return this.cm().cn(this.cm().position('relative'), tinted && this.cm().bgPrimarySubtle)
  }

  /**
   * Whether the margin mark is named (a non-blank `markLabel`); an unnamed mark
   * is decorative (axe-core rejects an image with no name).
   * @returns True when a label is set.
   */
  markNamed(): boolean {
    return typeof this.markLabel === 'string' && this.markLabel.trim().length > 0
  }

  /**
   * The margin mark.
   * @returns The class string.
   */
  markClasses(): string {
    return this.cm().cn(
      this.cm().position('absolute'),
      this.cm().roundedFull,
      this.cm().bgPrimary,
      this.cm().hiddenBelow('md'),
    )
  }

  /**
   * The margin mark's inline style.
   * @returns The `style` attribute text.
   */
  markStyle(): string | null {
    return styleText({ left: '-0.9rem', top: '0.75em', width: '6px', height: '6px' })
  }

  /**
   * The pin row under an interactive block.
   * @returns The class string.
   */
  pinRowClasses(): string {
    return this.cm().cn(this.cm().hiddenFrom('md'), this.cm().flex({ justify: 'end' }))
  }

  /**
   * The pin button.
   * @returns The class string.
   */
  pinButtonClasses(): string {
    return this.cm().button({ variant: 'ghost', size: 'sm' })
  }

  /**
   * The notes column of a row.
   * @returns The class string.
   */
  gutterClasses(): string {
    return this.cm().cn(this.cm().hiddenBelow('md'), this.cm().stack(3))
  }

  /**
   * The notes column's inline style.
   * @param row - The row.
   * @returns The `style` attribute text.
   */
  gutterStyle(row: MarginNotesRow): string | null {
    const marginTop =
      this.align === 'first-target' ? this.firstTargetForRow(row).rowOffset : this.noteOffset(row)
    return styleText({
      width: this.gutterWidth ?? '18rem',
      flexShrink: 0,
      marginTop,
    })
  }

  /**
   * Optional per-note inline style in `'first-target'` desktop mode.
   * @param note - The note.
   * @param where - Which surface renders it.
   * @returns The `style` attribute text, or null when no offset applies.
   */
  noteStyle(note: MarginNote, where: NotePlacement): string | null {
    if (where !== 'gutter' || this.align !== 'first-target') return null
    for (const row of this.rows()) {
      if (row.notes.some((n) => n.id === note.id)) {
        const offset = this.firstTargetForRow(row).perNoteOffsets.get(note.id)
        return offset !== undefined ? styleText({ marginTop: offset }) : null
      }
    }
    return null
  }

  /**
   * One note's classes.
   * @param note - The note.
   * @returns The class string.
   */
  noteClasses(note: MarginNote): string {
    const emphasised = this.isEmphasised(note)
    return this.cm().cn(
      this.cm().sp('p', 3),
      this.cm().textSize('sm'),
      this.cm().textMuted,
      emphasised && this.cm().bgPrimarySubtle,
      emphasised && this.cm().shadowLifted,
    )
  }

  /**
   * The phone bar's spacer.
   * @returns The `style` attribute text.
   */
  spacerStyle(): string | null {
    return styleText({ height: '14rem' })
  }

  /**
   * The phone bar.
   * @returns The class string.
   */
  barClasses(): string {
    return this.cm().cn(
      this.cm().hiddenFrom('md'),
      this.cm().position('fixed'),
      this.cm().surface,
      this.cm().borderT,
      this.cm().shadowLifted,
      this.cm().sp('p', 3),
      this.cm().stack(2),
    )
  }

  /**
   * The phone bar's inline style.
   * @returns The `style` attribute text.
   */
  barStyle(): string | null {
    return styleText({ left: 0, right: 0, bottom: 0, zIndex: 20 })
  }

  /**
   * The phone panel's inline style.
   * @returns The `style` attribute text.
   */
  panelStyle(): string | null {
    return styleText({ maxHeight: '40vh', overflowY: 'auto' })
  }

  /**
   * The dismiss button.
   * @returns The class string.
   */
  dismissClasses(): string {
    return this.cm().cn(this.cm().button({ variant: 'ghost', size: 'sm' }), this.cm().touchTarget)
  }

  /**
   * One switch group.
   * @param placement - Where the group is rendered.
   * @returns The class string.
   */
  switchesClasses(placement: SwitchPlacement): string {
    void placement
    return this.cm().flex({ direction: 'row', wrap: 'wrap', gap: 'md', align: 'center' })
  }
}

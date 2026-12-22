/**
 * A colored context ring with progressive context, session and allowance
 * details — the Angular counterpart of `@molecule/app-ide-react`'s
 * `ContextUsageIndicator` (see that file for the design notes): the same
 * inputs (React prop names), the same DOM for the same input, the same
 * callbacks and service calls.
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  type OnChanges,
  signal,
  type SimpleChanges,
  untracked,
} from '@angular/core'

import type { ContextCategory, ContextCompaction, ContextUsage } from '@molecule/app-ai-chat'
import { formatTokenCount } from '@molecule/app-ai-models'
import { useTranslation } from '@molecule/app-angular'
import {
  buildContextHistoryChart,
  contextCategoryColor,
  contextCategoryLabel,
  mergeContextHistory,
  sortedCompositionCategories,
} from '@molecule/app-ide-panel-logic/panels'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Modal, Progress, Tooltip } from '@molecule/app-ui-angular'

import { useContextSessionUsage } from '../hooks/useContextSessionUsage.js'
import { ContextSessionUsage } from './context-session-usage.component.js'

/** Props for {@link ContextUsageIndicator} — the React prop names, React's own contract. */
export interface ContextUsageIndicatorProps {
  /** The conversation's current usage sample. */
  usage: ContextUsage
  /** The earlier samples of the conversation, for the history chart. */
  history?: ContextUsage[]
  /** The completed compactions of the conversation. */
  compactions?: ContextCompaction[]
  /** The project whose session totals load; absent renders no refresh button. */
  projectId?: string
  /** The conversation the usage belongs to (`null` scopes the session to the project). */
  conversationId?: string | null
  /** Opens the chat settings; absent renders no settings button. */
  onOpenSettings?: () => void
}

/** The tooltip box's inline style, fixed for every case (React's literal). */
const TOOLTIP_STYLE: Record<string, string | number> = {
  width: 312,
  maxWidth: 'calc(100vw - 32px)',
  whiteSpace: 'normal',
  padding: 0,
  borderRadius: 3,
  boxShadow: '0 12px 32px rgba(0, 0, 0, 0.28)',
}

/**
 * A colored context ring with progressive context, session and allowance
 * details.
 */
@Component({
  selector: 'div[mol-context-usage-indicator]',
  standalone: true,
  imports: [NgTemplateOutlet, Modal, Progress, Tooltip, ContextSessionUsage],
  inputs: ['usage', 'history', 'compactions', 'projectId', 'conversationId', 'onOpenSettings'],
  host: {
    style: 'margin-left: auto',
    '(mouseover)': 'onWrapperOver($event)',
    '(mouseout)': 'onWrapperOut($event)',
    '(focusin)': 'onWrapperFocusIn($event)',
    '(focusout)': 'preview.set(false)',
  },
  // prettier-ignore
  template: `<ng-template #summary let-showWindow="showWindow"><div style="display: flex; flex-direction: column; gap: 6px"><div [class]="headerClass()"><strong [class]="xsClass()" style="font-weight: 600">{{ status() }}</strong><strong [class]="percentClass()" style="font-variant-numeric: tabular-nums; font-weight: 600">{{ percent() }}%</strong></div><div [class]="mutedXs()" style="display: flex; justify-content: space-between; align-items: baseline; gap: 8px"><span>{{ targetLabel() }}</span><span style="font-variant-numeric: tabular-nums">{{ tokensText() }} {{ tokenUnit() }}</span></div><div mol-progress [value]="percent()" [color]="tone()" [size]="'sm'"></div><div [class]="mutedXs()" style="display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; opacity: 0.85"><span>{{ headroomText() }}</span>@if (showWindow) {<span style="font-variant-numeric: tabular-nums">{{ windowSizeText() }}</span>}</div></div></ng-template>@for (view of [sessionKey()]; track view) {<mol-tooltip placement="top-end" automationId="chat-context-tooltip" [style]="tooltipStyle()"><button type="button" [class]="triggerClass()" [attr.style]="triggerStyle()" data-mol-id="chat-context-usage" [attr.aria-label]="ariaLabel()" aria-haspopup="dialog" [attr.aria-expanded]="open() ? 'true' : 'false'" (click)="openModal()" (keydown)="onTriggerKeydown($event)"><span [class]="color()" aria-hidden="true" data-ctx-pct [attr.style]="pctStyle()">{{ percent() }}%</span><svg [class]="color()" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="8" fill="none" stroke="currentColor" stroke-width="2" opacity=".15"></circle><circle cx="9" cy="9" r="8" fill="none" stroke="currentColor" stroke-width="2" [attr.stroke-dasharray]="dasharray()" [attr.stroke-dashoffset]="dashoffset()" transform="rotate(-90 9 9)" stroke-linecap="round"></circle></svg></button><ng-container ngProjectAs="[slot=content]"><div role="button" tabindex="0" data-mol-id="chat-context-tooltip-card" style="display: flex; flex-direction: column; cursor: pointer" (mouseover)="onContentOver($event)" (mouseout)="onContentOut($event)" (click)="openModal()" (keydown)="onTooltipCardKeydown($event)"><div style="padding: 12px 14px 10px"><ng-container [ngTemplateOutlet]="summary" [ngTemplateOutletContext]="{ showWindow: false }"></ng-container></div><div style="padding: 10px 14px; border-top: 1px solid rgba(128, 128, 128, 0.16)"><div mol-context-session-usage [data]="sessionData()" [loading]="session.loading()" [failed]="session.failed()"></div></div><div style="padding: 8px 14px; border-top: 1px solid rgba(128, 128, 128, 0.14); background: rgba(128, 128, 128, 0.05); display: flex; align-items: center; justify-content: space-between; gap: 8px"><span [class]="mutedXs()">{{ openDetailsText() }}</span><svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" style="flex-shrink: 0; opacity: 0.6"><path d="M4.5 3l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path></svg></div></div></ng-container></mol-tooltip>@if (open()) {<mol-modal [open]="true" (close)="closeModal()" [title]="title()" [size]="'lg'" automationId="chat-context-modal"><div style="display: flex; flex-direction: column; gap: 14px"><section data-mol-id="chat-context-overview" style="border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; overflow: hidden"><div style="padding: 14px 16px"><ng-container [ngTemplateOutlet]="summary" [ngTemplateOutletContext]="{ showWindow: true }"></ng-container>@if (target() != null) {<p [class]="mutedXs()" style="margin: 8px 0px 0px; opacity: 0.85; line-height: 1.45">{{ targetHelpText() }}</p>}</div><div style="padding: 12px 16px; border-top: 1px solid rgba(128, 128, 128, 0.14)"><div mol-context-session-usage [data]="sessionData()" [loading]="session.loading()" [failed]="session.failed()" [layout]="'grid'"></div></div>@if (projectId || onOpenSettings) {<div style="padding: 8px 16px; border-top: 1px solid rgba(128, 128, 128, 0.14); background: rgba(128, 128, 128, 0.04); display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap">@if (projectId) {<button type="button" data-mol-id="chat-context-refresh" [class]="secondaryAction()" [disabled]="session.loading()" (click)="session.refresh()">{{ refreshLabel() }}</button>}@if (onOpenSettings) {<button type="button" data-mol-id="chat-context-settings" [class]="secondaryAction()" (click)="openSettings()">{{ settingsLabel() }}</button>}</div>}</section>@if (usage.composition) {<section data-mol-id="chat-context-composition" style="border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px"><div style="display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap"><h3 [class]="sectionHeadingClass()" style="margin: 0px">{{ breakdownLabel() }}</h3><p [class]="mutedXs()" style="margin: 0px; font-variant-numeric: tabular-nums">@if (usage.composition.actualInputTokens != null) { {{ actualText() }} } @else { {{ pendingText() }} }</p></div>@if (barCategories().length > 0) {<div data-mol-id="chat-context-composition-bar" aria-hidden="true" style="display: flex; gap: 2px; height: 8px; border-radius: 9999px; overflow: hidden; background: rgba(128, 128, 128, 0.12)">@for (category of barCategories(); track category.id) {<span [attr.style]="barSegmentStyle(category)"></span>}</div>}<div style="overflow-x: auto"><table [class]="cm.table" style="text-align: left; border-collapse: collapse; font-size: 12px"><caption class="{{ cm.srOnly }}">{{ breakdownLabel() }}</caption><thead [class]="cm.tableHeader"><tr style="border-color: rgba(128, 128, 128, 0.16)"><th [class]="cm.tableHead" style="height: auto; padding: 6px 8px; font-size: 11px">{{ categoryLabel() }}</th><th [class]="cm.tableHead" style="height: auto; padding: 6px 8px; font-size: 11px; text-align: right">{{ tokensLabel() }}</th><th [class]="cm.tableHead" style="height: auto; padding: 6px 8px; font-size: 11px; text-align: right">{{ shareLabel() }}</th><th [class]="cm.tableHead" style="height: auto; padding: 6px 8px; font-size: 11px; text-align: right">{{ bytesLabel() }}</th></tr></thead><tbody [class]="cm.tableBody">@for (category of categories(); track category.id) {<tr [class]="cm.tableRow" style="border-color: rgba(128, 128, 128, 0.16)"><th scope="row" [class]="cm.tableCell" style="padding: 6px 8px; font-weight: 500"><span style="display: inline-flex; align-items: center; gap: 8px"><span aria-hidden="true" [attr.style]="dotStyle(category.id)"></span>{{ categoryLabelOf(category.id) }}</span></th><td [class]="cm.tableCell" style="padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap">{{ estimateCell(category) }}</td><td [class]="cm.tableCell" style="padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap"><span style="display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px">@if (category.percent != null) {<span aria-hidden="true" style="width: 36px; height: 4px; border-radius: 9999px; overflow: hidden; background: rgba(128, 128, 128, 0.16); display: inline-block"><span [attr.style]="shareBarStyle(category)"></span></span>}<span>{{ shareCell(category) }}</span></span></td><td [class]="bytesCellClass()" style="padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap">{{ category.bytes.toLocaleString() }}</td></tr>}</tbody></table></div><p [class]="mutedXs()" style="margin: 0px; opacity: 0.85; line-height: 1.45">{{ estimateText() }}</p>@if (usage.composition.unknownTokenItems > 0 || usage.composition.serializationFailures > 0) {<p [class]="mutedXs()" style="margin: 0px; padding: 6px 10px; border-radius: 3px; border: 1px solid rgba(227, 179, 65, 0.32); background: rgba(227, 179, 65, 0.08); line-height: 1.45">{{ unknownText() }}</p>}</section>}@if (chart(); as chartValue) {<figure data-mol-id="chat-context-history" style="margin: 0px; border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px"><figcaption style="display: flex; align-items: baseline; justify-content: space-between; gap: 12px"><span [class]="sectionHeadingClass()">{{ historyLabel(chartValue.count) }}</span><span [class]="mutedXs()" style="font-variant-numeric: tabular-nums">{{ chartValue.maxText }} {{ tokenUnit() }}</span></figcaption><svg [class]="color()" viewBox="0 0 320 96" role="img" [attr.aria-label]="chartLabel()" style="width: 100%; height: 112px; display: block"><line x1="8" x2="312" y1="8" y2="8" stroke="currentColor" opacity=".12" stroke-width="1"></line><line x1="8" x2="312" y1="48" y2="48" stroke="currentColor" opacity=".12" stroke-width="1"></line><line x1="8" x2="312" y1="88" y2="88" stroke="currentColor" opacity=".16" stroke-width="1"></line><line x1="8" x2="312" [attr.y1]="chartValue.targetY" [attr.y2]="chartValue.targetY" stroke="currentColor" opacity=".45" stroke-width="1" stroke-dasharray="4 3"></line><polygon [attr.points]="chartValue.areaPoints" fill="currentColor" opacity=".12"></polygon><polyline [attr.points]="chartValue.points" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></polyline><circle [attr.cx]="chartValue.lastX" [attr.cy]="chartValue.lastY" r="3" fill="currentColor"></circle></svg><div [class]="mutedXs()" style="display: flex; justify-content: space-between; font-variant-numeric: tabular-nums"><span>{{ chartValue.startText }}</span><span>{{ chartValue.endText }}</span></div></figure>}@if (compactionList().length > 0) {<details data-mol-id="chat-context-compactions" style="border: 1px solid rgba(128, 128, 128, 0.2); border-radius: 3px; overflow: hidden"><summary [class]="summaryLabelClass()" style="padding: 9px 14px; cursor: pointer; user-select: none">{{ compactionsLabel() }}</summary><ul style="list-style: none; margin: 0px; padding: 6px 14px 10px; border-top: 1px solid rgba(128, 128, 128, 0.14); display: flex; flex-direction: column; gap: 4px">@for (event of compactionList(); track $index) {<li [class]="mutedXs()" style="font-variant-numeric: tabular-nums">{{ compactionText(event) }}</li>}</ul></details>}</div></mol-modal>}}`,
})
export class ContextUsageIndicator implements OnChanges {
  /**
   * React re-keys its whole view per conversation, so a navigation discards
   * the preview and the modal; reset them when either id changes.
   *
   * @param changes - The inputs Angular reports as changed.
   */
  ngOnChanges(changes: SimpleChanges): void {
    const changed = (key: 'projectId' | 'conversationId'): boolean => {
      const change = changes[key]
      return change !== undefined && change.previousValue !== change.currentValue
    }
    if (!changed('projectId') && !changed('conversationId')) return
    this.preview.set(false)
    this.open.set(false)
  }

  /** The conversation's current usage sample. */
  usage!: ContextUsage

  /** The earlier samples of the conversation, for the history chart. */
  history?: ContextUsage[]

  /** The completed compactions of the conversation. */
  compactions?: ContextCompaction[]

  /** The project whose session totals load; absent renders no refresh button. */
  projectId?: string

  /** The conversation the usage belongs to (`null` scopes the session to the project). */
  conversationId?: string | null

  /** Opens the chat settings; absent renders no settings button. */
  onOpenSettings?: () => void

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template's label bindings. */
  protected readonly t = this.i18n.t

  /** The active locale code (a change re-runs the bindings that read it). */
  protected readonly locale = this.i18n.locale

  /** The hover/preview state of this conversation's view. */
  protected readonly preview = signal(false)

  /** The details-modal state of this conversation's view. */
  protected readonly open = signal(false)

  /** The hook's bridges: the reactive props and visibility as signals. */
  protected readonly projectSignal = signal<string | undefined>(undefined)
  /** The conversation the hook scopes the totals to. */
  protected readonly conversationSignal = signal<string | null | undefined>(undefined)
  /** Whether the summary is visible (the preview showing or the modal open). */
  protected readonly activeSignal = signal(false)

  constructor() {
    effect(() => this.projectSignal.set(this.projectId))
    effect(() => this.conversationSignal.set(this.conversationId))
    effect(() => this.activeSignal.set(this.open() || this.preview()))
    effect(() => {
      void this.session.data()
      untracked(() => this.dataKey.set(this.sessionKey()))
    })
    effect(() => {
      const visible = this.preview()
      untracked(() => this.attachDismisser(visible))
    })
    inject(DestroyRef).onDestroy(() => this.attachDismisser(false))
    inject(DestroyRef)
  }

  /** Whether the page-wide Escape dismisser is attached. */
  private listening = false

  /**
   * Attaches or detaches the page-wide Escape dismisser for the preview.
   *
   * @param visible - Whether the preview is showing.
   */
  private attachDismisser(visible: boolean): void {
    if (typeof document === 'undefined') return
    if (visible && !this.listening) {
      document.addEventListener('keydown', this.onDocumentKeydown)
      this.listening = true
    } else if (!visible && this.listening) {
      document.removeEventListener('keydown', this.onDocumentKeydown)
      this.listening = false
    }
  }

  /** Dismisses an open preview on Escape from anywhere on the page. */
  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') this.preview.set(false)
  }

  /** The conversation whose reply the loaded totals belong to. */
  private readonly dataKey = signal('')

  /** The session-usage state (called in the injection context of the field). */
  protected readonly session = useContextSessionUsage(
    this.projectSignal,
    this.conversationSignal,
    this.activeSignal,
  )

  /** The session totals for the conversation on screen. */
  protected readonly sessionData = computed(() =>
    this.dataKey() === this.sessionKey() ? this.session.data() : null,
  )

  /** Whether a bubbling over/out event crossed the element boundary. */
  protected crossedBoundary(element: HTMLElement, event: MouseEvent): boolean {
    return !element.contains(event.relatedTarget as Node)
  }

  /** React's wrapper hover: only a boundary crossing toggles the preview. */
  protected onWrapperOver(event: MouseEvent): void {
    if (this.crossedBoundary(event.currentTarget as HTMLElement, event)) this.preview.set(true)
  }

  /** React's wrapper leave: only a boundary crossing dismisses the preview. */
  protected onWrapperOut(event: MouseEvent): void {
    if (this.crossedBoundary(event.currentTarget as HTMLElement, event)) this.preview.set(false)
  }

  /** React's focus handler: reveal the preview only for a focus-visible focus. */
  protected onWrapperFocusIn(event: FocusEvent): void {
    const el = event.target as HTMLElement
    try {
      this.preview.set(typeof el.matches === 'function' && el.matches(':focus-visible'))
    } catch (_error) {
      // :focus-visible unsupported here — don't show on focus; hover still applies.
    }
  }

  /** Moving into the tooltip keeps the preview open. */
  protected onContentOver(event: MouseEvent): void {
    if (this.crossedBoundary(event.currentTarget as HTMLElement, event)) this.preview.set(true)
  }

  /** Leaving the tooltip dismisses the preview after the grace timer. */
  protected onContentOut(event: MouseEvent): void {
    if (this.crossedBoundary(event.currentTarget as HTMLElement, event)) this.preview.set(false)
  }

  /** Opens the modal and dismisses the preview (React's onClick). */
  protected openModal(): void {
    this.preview.set(false)
    this.open.set(true)
  }

  /** Closes the modal (React's onClose). */
  protected closeModal(): void {
    this.open.set(false)
  }

  /** The Escape keydown on the trigger dismisses the preview at once. */
  protected onTriggerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') this.preview.set(false)
  }

  /** Keyboard activation on the clickable hover tooltip card opens the details modal. */
  protected onTooltipCardKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      this.openModal()
    }
  }

  /** Closes the modal and reports onOpenSettings. */
  protected openSettings(): void {
    this.open.set(false)
    this.onOpenSettings?.()
  }

  /** React's `key` for the view, from the project and conversation ids. */
  protected sessionKey(): string {
    return `${this.projectId ?? ''}:${this.conversationId ?? ''}`
  }

  /** The compaction threshold this sample rides on (may be undefined). */
  protected target(): number | undefined {
    return this.usage.backgroundCompactAtTokens ?? this.usage.compactAtTokens
  }

  /** The effective limit the ratio reads against (never below one). */
  protected limit(): number {
    return Math.max(1, this.target() ?? this.usage.contextWindow)
  }

  /** The context ratio, clamped at zero. */
  protected ratio(): number {
    return Math.max(0, this.usage.inputTokens / this.limit())
  }

  /** The rounded percentage the ring and the summary show. */
  protected percent(): number {
    return Math.round(this.ratio() * 100)
  }

  /** The semantic color class for the ratio. */
  protected color(): string {
    const cm = this.cm
    return this.ratio() < 0.5 ? cm.textSuccess : this.ratio() < 0.9 ? cm.textWarning : cm.textError
  }

  /** The progress bar's semantic tone for the ratio. */
  protected tone(): 'success' | 'warning' | 'error' {
    return this.ratio() < 0.5 ? 'success' : this.ratio() < 0.9 ? 'warning' : 'error'
  }

  /** The ring arcs' stroke-dasharray (the full circumference). */
  protected dasharray(): string {
    return `${16 * Math.PI}`
  }

  /** The second ring arc's stroke-dashoffset for the clamped ratio. */
  protected dashoffset(): string {
    return `${16 * Math.PI * (1 - Math.min(this.ratio(), 1))}`
  }

  /** The trigger's translated title (`Context usage`). */
  protected title(): string {
    void this.locale()
    return this.t('ide.chat.context.title', undefined, { defaultValue: 'Context usage' })
  }

  /** The limit's label: the compaction target, or the context window. */
  protected targetLabel(): string {
    void this.locale()
    return this.target()
      ? this.t('ide.chat.context.target', undefined, { defaultValue: 'Compaction target' })
      : this.t('ide.chat.context.window', undefined, { defaultValue: 'Context window' })
  }

  /** The status sentence above the bar. */
  protected status(): string {
    void this.locale()
    return this.target() != null && this.ratio() >= 1
      ? this.t('ide.chat.context.atTarget', undefined, { defaultValue: 'At compaction target' })
      : this.ratio() >= 0.9
        ? this.t('ide.chat.context.nearTarget', undefined, { defaultValue: 'Context nearly full' })
        : this.t('ide.chat.context.healthy', undefined, { defaultValue: 'Context has room' })
  }

  /** The trigger's aria label: the title, the tokens, the limit and the target. */
  protected ariaLabel(): string {
    void this.locale()
    const label = this.t(
      'ide.chat.context.indicator',
      {
        tokens: formatTokenCount(this.usage.inputTokens),
        limit: formatTokenCount(this.limit()),
        target: this.targetLabel(),
        percent: this.percent(),
      },
      { defaultValue: '{{tokens}} / {{limit}} tokens · {{target}} ({{percent}}%)' },
    )
    return `${this.title()}: ${label}`
  }

  /** The trigger button's style: the gap opens only while the preview shows. */
  protected triggerStyle(): string {
    return `display: inline-flex; gap: ${this.preview() ? '4px' : '0px'}`
  }

  /** The percentage span's style, from React's reveal widths. */
  protected pctStyle(): string {
    return `width: ${this.preview() ? 'auto' : '0px'}; opacity: ${this.preview() ? '1' : '0'}; overflow: hidden; white-space: nowrap; font-variant-numeric: tabular-nums; font-size: 11px; font-weight: 500; transition: opacity 150ms`
  }

  /** The tooltip box's inline style (hidden while the details modal is open). */
  protected tooltipStyle(): Record<string, string | number> {
    return this.open() ? { display: 'none', ...TOOLTIP_STYLE } : TOOLTIP_STYLE
  }

  /** The merged samples behind the history chart. */
  protected samples(): ContextUsage[] {
    return mergeContextHistory(this.history ?? [], [this.usage])
  }

  /** The history chart's geometry (null while a lone sample draws no chart). */
  protected chart(): {
    points: string
    areaPoints: string
    targetY: string
    lastX: string
    lastY: string
    count: number
    maxText: string
    startText: string
    endText: string
  } | null {
    void this.locale()
    const computedChart = buildContextHistoryChart(this.samples(), this.limit())
    if (!computedChart) return null
    return {
      points: computedChart.points,
      areaPoints: computedChart.areaPoints,
      targetY: computedChart.targetY,
      lastX: computedChart.lastX,
      lastY: computedChart.lastY,
      count: computedChart.count,
      maxText: formatTokenCount(computedChart.maxTokens),
      startText: computedChart.start ? new Date(computedChart.start).toLocaleTimeString() : '',
      endText: computedChart.end ? new Date(computedChart.end).toLocaleTimeString() : '',
    }
  }

  /** The composition table's measurable rows, best estimate first. */
  protected categories(): ContextCategory[] {
    return sortedCompositionCategories(this.usage.composition)
  }

  /** The composition categories with a positive percentage share for the stacked bar. */
  protected barCategories(): ContextCategory[] {
    return this.categories().filter((category) => (category.percent ?? 0) > 0)
  }

  /** The inline style for one stacked composition bar segment. */
  protected barSegmentStyle(category: ContextCategory): string {
    return `flex-grow: ${category.percent ?? 0}; flex-basis: 0px; min-width: 3px; background: ${contextCategoryColor(category.id)}`
  }

  /** The inline style for one category color dot. */
  protected dotStyle(id: ContextCategory['id']): string {
    return `width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: ${contextCategoryColor(id)}`
  }

  /** The inline style for one inline share progress fill. */
  protected shareBarStyle(category: ContextCategory): string {
    const width = Math.min(100, Math.max(0, category.percent ?? 0))
    return `display: block; width: ${width}%; height: 100%; border-radius: 9999px; background: ${contextCategoryColor(category.id)}`
  }

  /** The compactions, defaulting to the empty list React's default gives. */
  protected compactionList(): ContextCompaction[] {
    return this.compactions ?? []
  }

  /** A row's estimate cell: the localized token count, plus the unknown mark. */
  protected estimateCell(category: ContextCategory): string {
    return `${category.estimatedTokens?.toLocaleString() ?? '—'}${
      category.unknownItems > 0 ? ' + ?' : ''
    }`
  }

  /** A row's share cell: the percent, or the em-dash when unknown. */
  protected shareCell(category: ContextCategory): string {
    return category.percent == null ? '—' : `${category.percent}%`
  }

  /** A row's localized category name. */
  protected categoryLabelOf(id: Parameters<typeof contextCategoryLabel>[1]): string {
    void this.locale()
    return contextCategoryLabel(this.t, id)
  }

  /** A completed compaction's line (React's compaction interpolation). */
  protected compactionText(event: ContextCompaction): string {
    void this.locale()
    return this.t(
      'ide.chat.context.compaction',
      {
        at: new Date(event.at).toLocaleTimeString(),
        before: event.beforeChars.toLocaleString(),
        after: event.afterChars.toLocaleString(),
        seconds: Math.round(event.elapsedMs / 1000),
      },
      { defaultValue: '{{at}} · {{before}} → {{after}} characters · {{seconds}}s' },
    )
  }

  /** The summary header row's class list. */
  protected headerClass(): string {
    return this.cm.flex({ justify: 'between', align: 'baseline', gap: 'md' })
  }

  /** Extra-small text class. */
  protected xsClass(): string {
    return this.cm.textSize('xs')
  }

  /** Semantic color + sm size class for the percentage readout. */
  protected percentClass(): string {
    return this.cm.cn(this.color(), this.cm.textSize('sm'))
  }

  /** The muted xs line's class list. */
  protected mutedXs(): string {
    return this.cm.cn(this.cm.textMuted, this.cm.textSize('xs'))
  }

  /** Section heading class (`semibold` + `xs`). */
  protected sectionHeadingClass(): string {
    return this.cm.cn(this.cm.fontWeight('semibold'), this.cm.textSize('xs'))
  }

  /** Compactions summary label class (`medium` + `xs`). */
  protected summaryLabelClass(): string {
    return this.cm.cn(this.cm.fontWeight('medium'), this.cm.textSize('xs'))
  }

  /** Bytes table cell class (`tableCell` + `textMuted`). */
  protected bytesCellClass(): string {
    return this.cm.cn(this.cm.tableCell, this.cm.textMuted)
  }

  /** The refresh/settings buttons' class list. */
  protected secondaryAction(): string {
    return this.cm.cn(
      this.cm.button({ variant: 'outline', color: 'secondary', size: 'xs' }),
      this.cm.touchTargetCompact,
    )
  }

  /** The trigger button's class list. */
  protected triggerClass(): string {
    return this.cm.cn(this.cm.button({ variant: 'ghost', size: 'xs' }), this.cm.touchTarget)
  }

  /** The summary's token line: the input over the limit, bare. */
  protected tokensText(): string {
    return `${formatTokenCount(this.usage.inputTokens)} / ${formatTokenCount(this.limit())}`
  }

  /** The token unit's localized word. */
  protected tokenUnit(): string {
    void this.locale()
    return this.t('ide.chat.context.tokenUnit', undefined, { defaultValue: 'tokens' })
  }

  /** The headroom line's localized text. */
  protected headroomText(): string {
    void this.locale()
    return this.t(
      'ide.chat.context.headroom',
      { tokens: formatTokenCount(Math.max(0, this.limit() - this.usage.inputTokens)) },
      { defaultValue: '{{tokens}} tokens of headroom' },
    )
  }

  /** The details hint's localized text. */
  protected openDetailsText(): string {
    void this.locale()
    return this.t('ide.chat.context.openDetails', undefined, {
      defaultValue: 'Click for breakdown, history and settings',
    })
  }

  /** The refresh button's localized label. */
  protected refreshLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.refresh', undefined, { defaultValue: 'Refresh usage' })
  }

  /** The settings button's localized label. */
  protected settingsLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.settings', undefined, { defaultValue: 'Chat settings' })
  }

  /** The target help line's localized text. */
  protected targetHelpText(): string {
    void this.locale()
    return this.t('ide.chat.context.targetHelp', undefined, {
      defaultValue:
        'Compaction is scheduled around this target; progress can continue while the summary is prepared.',
    })
  }

  /** The model window line's localized text. */
  protected windowSizeText(): string {
    void this.locale()
    return this.t(
      'ide.chat.context.windowSize',
      { tokens: formatTokenCount(this.usage.contextWindow) },
      { defaultValue: 'Model context window: {{tokens}} tokens.' },
    )
  }

  /** The breakdown heading's localized label. */
  protected breakdownLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.breakdown', undefined, { defaultValue: 'Request composition' })
  }

  /** The provider-reported input line's localized text. */
  protected actualText(): string {
    void this.locale()
    const composition = this.usage.composition
    return this.t(
      'ide.chat.context.actual',
      { tokens: composition!.actualInputTokens!.toLocaleString() },
      { defaultValue: 'Provider-reported input: {{tokens}} tokens (including cached input).' },
    )
  }

  /** The pending-provider line's localized text. */
  protected pendingText(): string {
    void this.locale()
    return this.t('ide.chat.context.pending', undefined, {
      defaultValue: 'Provider usage is pending; current token counts are estimates.',
    })
  }

  /** The known-text estimate line's localized text. */
  protected estimateText(): string {
    void this.locale()
    const composition = this.usage.composition
    return this.t(
      'ide.chat.context.estimate',
      {
        tokens: composition!.estimatedTokens.toLocaleString(),
        bytes: composition!.totalBytes.toLocaleString(),
        chars: composition!.totalChars.toLocaleString(),
      },
      {
        defaultValue:
          'Known text estimate: {{tokens}} tokens. Request: {{chars}} characters / {{bytes}} bytes. Shares describe estimated tokens, not billed allocation.',
      },
    )
  }

  /** The unknown-cost line's localized text. */
  protected unknownText(): string {
    void this.locale()
    return this.t('ide.chat.context.unknown', undefined, {
      defaultValue:
        'Some image, attachment, or unmeasurable content has an unknown token cost and is excluded from estimated shares.',
    })
  }

  /** The table headers' localized labels. */
  protected categoryLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.category', undefined, { defaultValue: 'Category' })
  }

  /** The token column's localized label. */
  protected tokensLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.tokens', undefined, { defaultValue: 'Est. tokens' })
  }

  /** The share column's localized label. */
  protected shareLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.share', undefined, { defaultValue: 'Share' })
  }

  /** The bytes column's localized label. */
  protected bytesLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.bytes', undefined, { defaultValue: 'Bytes' })
  }

  /** The history caption's localized text. */
  protected historyLabel(count: number): string {
    void this.locale()
    return this.t(
      'ide.chat.context.history',
      { count },
      { defaultValue: 'Context over time · {{count}} requests' },
    )
  }

  /** The chart's localized aria label. */
  protected chartLabel(): string {
    void this.locale()
    return this.t('ide.chat.context.chart', undefined, {
      defaultValue: 'Input tokens over time; dashed line marks the current target',
    })
  }

  /** The compactions summary's localized text. */
  protected compactionsLabel(): string {
    void this.locale()
    return this.t(
      'ide.chat.context.compactions',
      { count: this.compactionList().length },
      { defaultValue: 'Completed compactions: {{count}}' },
    )
  }
}

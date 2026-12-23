/**
 * The work tray: one full-width row of chips — plan, background tasks, tests,
 * uncommitted files — that sits UNDER the composer's rounded top edge like a
 * layer behind it. The row holds the sections: each is a `DockStrip` that draws
 * its chip where it stands, so the chips keep the order the sections are given
 * in, and, when its chip is open, its detail below the row; one section is open
 * at a time. The tray has a top, left and right border and no bottom edge: the
 * composer is drawn over its lower 8px.
 *
 * Angular counterpart of `@molecule/app-ide-react`'s `WorkCard` (see that
 * file for the design notes): the same DOM for the same input, the same tray
 * state. The host element is React's frame (`div[mol-work-card]` carries the
 * `data-mol-id` and the frame's border and surface); the template holds the
 * chip row (which holds the projected strips) and the detail element. The tray holds its
 * state as writable signals ({@link TrayState}, this component's own token)
 * and provides `WorkTrayContext` (the read-only shape the Angular `DockStrip`
 * injects) to its projected content; publishing the detail element happens
 * as soon as the view has it, and the shared parent view
 * is marked for check so the strips' next check reads them. The component is
 * a part (React renders it inside ChatPanel without exporting it), so it
 * lives in `src/parts/`. Styling uses `getClassMap()` (`cm.*`); the only
 * inline styles are layout the ClassMap can't express, serialized through
 * `styleText` the way React writes numbers (`8` → `8px`), with the theme
 * colors in the serialized `rgb()` form React's style attribute carries.
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import {
  afterEveryRender,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  inject,
  InjectionToken,
  Injector,
  type Signal,
  signal,
  TemplateRef,
  type WritableSignal,
} from '@angular/core'

import { useThemeMode } from '@molecule/app-angular'
import { styleText } from '@molecule/app-ui-angular'

import { WorkTrayContext, type WorkTrayValue } from './dock-strip.component.js'

/**
 * Host context provided by `ChatPanel` so child `<span mol-chat-work-tray-item>`
 * elements can register themselves (opening the work tray above the composer)
 * and portal their chips directly into the tray's chip row.
 */
export interface ChatWorkTrayHostValue {
  /** Mount container inside {@link WorkCard}'s chip row while visible, else `null`. */
  trayEl: Signal<HTMLElement | null>
  /** Whether the enclosing `ChatPanel` is active (has a `projectId`). */
  active: Signal<boolean>
  /** Registers one mounted item; returns the cleanup unregister callback. */
  registerItem: () => () => void
}

/** Provided by `ChatPanel`; `null` outside a `ChatPanel`. */
export const ChatWorkTrayContext = new InjectionToken<ChatWorkTrayHostValue | null>(
  'WorkCard.ChatWorkTrayContext',
  { factory: () => null },
)

/** The frame surface React's style attribute carries, per theme mode. */
const SURFACE = {
  /** Light: an off-white page chip row. */
  light: 'rgb(246, 248, 250)',
  /** Dark: a whisper of white over the page. */
  dark: 'rgba(255, 255, 255, 0.04)',
} as const

/** The frame edge React's style attribute carries, per theme mode. */
const EDGE = {
  /** Light: the hairline gray of a page card. */
  light: 'rgb(208, 215, 222)',
  /** Dark: the hairline gray of a dark card. */
  dark: 'rgb(61, 68, 77)',
} as const

/** The stacked action row's top hairline divider, per theme mode. */
const DIVIDER = {
  /** Light: subtle hairline separating the chips row from the action row. */
  light: 'rgba(208, 215, 222, 0.75)',
  /** Dark: subtle hairline separating the chips row from the action row. */
  dark: 'rgba(61, 68, 77, 0.75)',
} as const

/**
 * Collect visible chip elements, flattening `display: contents` portal wrappers.
 *
 * @param container - The chips row container element.
 * @returns Visible chip elements inside the container.
 */
function collectVisibleChips(container: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  for (const child of Array.from(container.children)) {
    if (!(child instanceof HTMLElement)) continue
    if (child.style.display === 'contents') {
      out.push(...collectVisibleChips(child))
      continue
    }
    if (child.getBoundingClientRect().width > 0) {
      out.push(child)
    }
  }
  return out
}

/** Props for {@link WorkCard}. */
export interface WorkCardProps {
  /** Status chips (plan, background tasks, tests, package updates, etc.). */
  children?: unknown
  /**
   * Optional primary action strip (the Commit split-button). Sits right-aligned
   * on the same row while everything fits cleanly, and drops into a dedicated
   * hairline-separated footer strip when the tray would otherwise wrap into a
   * jagged staircase.
   */
  action?: TemplateRef<unknown> | string | null
  /** Quiet left-hand summary shown opposite `action` when the tray stacks into two rows. */
  actionSummary?: TemplateRef<unknown> | string | null
}

/** The tray's inline styles, serialized the way React writes them. */
const s = {
  /**
   * The frame's edge and surface, exploded into the longhands the DOM keeps.
   *
   * @param isLight - Light theme.
   * @returns The `style` attribute text.
   */
  root: (isLight: boolean): string | null =>
    styleText({
      background: isLight ? SURFACE.light : SURFACE.dark,
      borderColor: `${isLight ? EDGE.light : EDGE.dark} ${isLight ? EDGE.light : EDGE.dark} currentcolor`,
      borderImage: 'none',
      borderRadius: '3px 3px 0 0',
      borderStyle: 'solid solid none',
      borderWidth: '1px 1px medium',
      boxSizing: 'border-box',
      flexShrink: 0,
      // Tucked 3px under the composer, which is drawn on top of it (matching 3px top radius).
      marginBottom: -3,
      paddingBottom: 3,
      position: 'relative',
    }),
  /** The chip row when no primary action is present. */
  header: styleText({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px 6px',
    padding: 6,
  }),
  /** The single-row wrapper when chips and action fit on one row. */
  singleRow: styleText({
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 6,
    padding: 6,
  }),
  /** The chips group inside the single-row layout. */
  singleRowChips: styleText({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  }),
  /** The action wrapper inside the single-row layout. */
  singleRowActionWrap: styleText({
    marginLeft: 'auto',
    flexShrink: 0,
    display: 'inline-flex',
  }),
  /** The chips row when stacked above the action footer strip. */
  stackedChips: styleText({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px 6px',
    padding: '5px 6px',
  }),
  /**
   * The hairline-separated footer strip when stacked.
   *
   * @param isLight - Light theme.
   * @returns The `style` attribute text.
   */
  actionRow: (isLight: boolean): string | null =>
    styleText({
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      padding: '5px 6px',
      borderTop: `1px solid ${isLight ? DIVIDER.light : DIVIDER.dark}`,
    }),
  /** The summary slot opposite the action when stacked. */
  actionSummaryWrap: styleText({ minWidth: 0, flex: 1 }),
  /** The action wrapper inside the stacked footer strip. */
  stackedActionWrap: styleText({ flexShrink: 0, display: 'inline-flex' }),
  /** The open section's detail, scrolled when tall. */
  detail: styleText({ maxHeight: 220, overflowY: 'auto' }),
} as const

/**
 * The tray state the frame itself writes: the element signals writable, the
 * open section and its toggle. `WorkTrayContext` (the strips' read-only view)
 * is provided from the same state.
 */
interface TrayState {
  /** Where the open section's detail goes; null until the frame's view has rendered it. */
  detailEl: WritableSignal<HTMLElement | null>
  /** The open section's `molId`, if any. */
  openId: WritableSignal<string | null>
  /** Open this section (or close it, when it is already the open one). */
  toggle(id: string): void
}

/** The tray state token, held writable for the frame itself. */
const TrayStateToken = new InjectionToken<TrayState>('WorkCard.TrayState')

/**
 * Reads the tray state the component provides to its strips.
 *
 * @returns The tray state.
 */
function providedTray(): TrayState {
  return inject(TrayStateToken)
}

/**
 * The work tray frame, keeping chips and primary action on one row when they
 * fit and stacking cleanly into two hairline-separated rows when narrow.
 */
@Component({
  selector: 'div[mol-work-card]',
  standalone: true,
  imports: [NgTemplateOutlet],
  inputs: ['action', 'actionSummary'],
  providers: [
    {
      provide: TrayStateToken,
      useFactory: (): TrayState => {
        const openId = signal<string | null>(null)
        return {
          detailEl: signal<HTMLElement | null>(null),
          openId,
          toggle: (id: string): void => {
            openId.set(openId() === id ? null : id)
          },
        }
      },
    },
    {
      provide: WorkTrayContext,
      useFactory: (state: TrayState): WorkTrayValue => ({
        detailEl: state.detailEl,
        openId: state.openId,
        toggle: (id: string): void => state.toggle(id),
      }),
      deps: [TrayStateToken],
    },
  ],
  host: {
    'data-mol-id': 'work-card',
    '[attr.data-stacked]': "stacked() ? 'true' : null",
    '[attr.style]': 'rootStyle()',
  },
  // prettier-ignore
  template: `<ng-template #chipsTpl><ng-content /></ng-template>@if (action) {@if (stacked()) {<div mol-tray-chips data-mol-id="work-card-chips" [attr.style]="s.stackedChips"><ng-container [ngTemplateOutlet]="chipsTpl" /></div><div data-mol-id="work-card-action-row" [attr.style]="actionRowStyle()"><div [attr.style]="s.actionSummaryWrap">@if (actionSummary; as summary) {@if (isTpl(summary)) {<ng-container [ngTemplateOutlet]="summary" [ngTemplateOutletInjector]="injector" />} @else {{{ summary }}}}</div><div mol-tray-action [attr.style]="s.stackedActionWrap">@if (isTpl(action)) {<ng-container [ngTemplateOutlet]="action" [ngTemplateOutletInjector]="injector" />} @else {{{ action }}}</div></div>} @else {<div [attr.style]="s.singleRow"><div mol-tray-chips data-mol-id="work-card-chips" [attr.style]="s.singleRowChips"><ng-container [ngTemplateOutlet]="chipsTpl" /></div><div mol-tray-action [attr.style]="s.singleRowActionWrap">@if (isTpl(action)) {<ng-container [ngTemplateOutlet]="action" [ngTemplateOutletInjector]="injector" />} @else {{{ action }}}</div></div>}} @else {<div mol-tray-header [attr.style]="s.header"><ng-container [ngTemplateOutlet]="chipsTpl" /></div>}<div mol-tray-detail [attr.style]="s.detail"></div>`,
})
export class WorkCard {
  /** Optional primary action strip (the Commit split-button). */
  action?: TemplateRef<unknown> | string | null

  /** Quiet left-hand summary shown opposite `action` when stacked. */
  actionSummary?: TemplateRef<unknown> | string | null

  /** The tray's inline styles. */
  protected readonly s = s

  /** Whether the chips and primary action have stacked into two rows. */
  protected readonly stacked = signal(false)

  /** Element injector forwarded to `action`/`actionSummary` templates so `DockStrip` injects `WorkTrayContext`. */
  protected readonly injector = inject(Injector)

  /** The tray state the strips read. */
  private readonly tray = providedTray()

  /** The bonded theme mode, read at render the way React reads it. */
  private readonly mode = useThemeMode()

  /** The frame element (React's root div). */
  private readonly hostEl = inject(ElementRef).nativeElement as HTMLElement

  /** Marks for check when a publish or layout flip lands, so the strips re-read. */
  private readonly changeDetector = inject(ChangeDetectorRef)

  /** Active `ResizeObserver` watching the frame, chips row and action wrapper. */
  private resizeObserver: ResizeObserver | null = null

  /** Last observed chips container element. */
  private observedChipsEl: HTMLElement | null = null

  /** Last observed action wrapper element. */
  private observedActionEl: HTMLElement | null = null

  constructor() {
    afterEveryRender(() => this.syncLayout())
    inject(DestroyRef).onDestroy(() => this.disconnectObserver())
  }

  /**
   * Publishes the detail element once the view exists, and re-checks afterwards
   * so a publish that lands after a strip's check still reaches it (Angular
   * checks this component and its projected strips in one pass, and the
   * strips read the signals in their own checks). The template marks the
   * chip row and the detail element with `mol-*` attributes the conformance normalizer drops, the
   * way the strip's own detail holder is found.
   */
  ngAfterViewInit(): void {
    this.publishTrayElements()
  }

  /** Publishes again on every check, until the element is in place. */
  ngDoCheck(): void {
    this.publishTrayElements()
  }

  /**
   * The frame's edge and surface for the current theme mode.
   * @returns The `style` attribute text.
   */
  protected rootStyle(): string | null {
    return s.root(this.mode() === 'light')
  }

  /**
   * The stacked action row's border and layout for the current theme mode.
   * @returns The `style` attribute text.
   */
  protected actionRowStyle(): string | null {
    return s.actionRow(this.mode() === 'light')
  }

  /**
   * Whether an input holds a template rather than plain text.
   *
   * @param value - The input.
   * @returns True when it renders through a template.
   */
  protected isTpl(value: unknown): value is TemplateRef<unknown> {
    return value instanceof TemplateRef
  }

  /**
   * Puts the detail element where the strips read it. The
   * first publish that actually lands marks the shared parent view for check,
   * so the strips' next check runs in this render cycle; setting a signal to
   * the element it already holds is a no-op and re-marks nothing.
   */
  private publishTrayElements(): void {
    const detail = this.hostEl.querySelector<HTMLElement>(':scope > [mol-tray-detail]')
    if (!detail || this.tray.detailEl() === detail) return
    this.tray.detailEl.set(detail)
    this.changeDetector.markForCheck()
  }

  /** Syncs the `ResizeObserver` targets and evaluates whether the tray must stack. */
  private syncLayout(): void {
    if (!this.action) {
      this.disconnectObserver()
      if (this.stacked()) {
        this.stacked.set(false)
        this.changeDetector.markForCheck()
      }
      return
    }
    const chipsEl = this.hostEl.querySelector<HTMLElement>('[mol-tray-chips]')
    const actionEl = this.hostEl.querySelector<HTMLElement>('[mol-tray-action]')
    if (!chipsEl || !actionEl) return

    this.evaluateStacked(chipsEl, actionEl)

    if (typeof ResizeObserver === 'undefined') return
    if (
      !this.resizeObserver ||
      this.observedChipsEl !== chipsEl ||
      this.observedActionEl !== actionEl
    ) {
      this.disconnectObserver()
      this.observedChipsEl = chipsEl
      this.observedActionEl = actionEl
      this.resizeObserver = new ResizeObserver(() => {
        const currentChips = this.hostEl.querySelector<HTMLElement>('[mol-tray-chips]')
        const currentAction = this.hostEl.querySelector<HTMLElement>('[mol-tray-action]')
        if (currentChips && currentAction) this.evaluateStacked(currentChips, currentAction)
      })
      this.resizeObserver.observe(this.hostEl)
      this.resizeObserver.observe(chipsEl)
      this.resizeObserver.observe(actionEl)
    }
  }

  /**
   * Measures the chips and primary action against the frame width and updates
   * `stacked` when the single-row layout would overflow.
   *
   * @param chipsEl - The chips container.
   * @param actionEl - The action wrapper.
   */
  private evaluateStacked(chipsEl: HTMLElement, actionEl: HTMLElement): void {
    const available = this.hostEl.clientWidth - 12 // 6px horizontal padding each side
    if (available <= 0) {
      if (this.stacked()) {
        this.stacked.set(false)
        this.changeDetector.markForCheck()
      }
      return
    }
    const chipChildren = collectVisibleChips(chipsEl)
    if (chipChildren.length === 0) {
      if (this.stacked()) {
        this.stacked.set(false)
        this.changeDetector.markForCheck()
      }
      return
    }
    const chipsWidth =
      chipChildren.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) +
      Math.max(0, chipChildren.length - 1) * 6
    const actionWidth = actionEl.getBoundingClientRect().width
    const needsStack = chipsWidth + 8 + actionWidth > available
    if (this.stacked() !== needsStack) {
      this.stacked.set(needsStack)
      this.changeDetector.markForCheck()
    }
  }

  /** Disconnects the active `ResizeObserver`, if any. */
  private disconnectObserver(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }
    this.observedChipsEl = null
    this.observedActionEl = null
  }
}

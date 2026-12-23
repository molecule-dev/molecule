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

import {
  ChangeDetectorRef,
  Component,
  ElementRef,
  inject,
  InjectionToken,
  type OnDestroy,
  type Signal,
  signal,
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

/** Props for {@link WorkCard}. */
export interface WorkCardProps {
  /** Status chips and work-tray controls (plan, background tasks, tests, updates, commit). */
  children?: unknown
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
  /** The unified single-row horizontally scrollable strip of work-tray chips and controls. */
  chips: styleText({
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 6,
    padding: 6,
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'none',
  }),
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
 * The work tray frame, rendering one cohesive left-aligned wrapping row of
 * chips and controls with symmetric 6px spacing, plus a shared detail drawer
 * underneath when a strip is expanded.
 */
@Component({
  selector: 'div[mol-work-card]',
  standalone: true,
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
    '[attr.style]': 'rootStyle()',
  },
  // prettier-ignore
  template: `<div data-mol-id="work-card-chips" [attr.style]="s.chips"><ng-content /></div><div mol-tray-detail [attr.style]="s.detail"></div>`,
})
export class WorkCard implements OnDestroy {
  /** The tray's inline styles. */
  protected readonly s = s

  /** The tray state the strips read. */
  private readonly tray = providedTray()

  /** The bonded theme mode, read at render the way React reads it. */
  private readonly mode = useThemeMode()

  /** The frame element (React's root div). */
  private readonly hostEl = inject(ElementRef).nativeElement as HTMLElement

  /** Marks for check when a publish lands, so the strips re-read. */
  private readonly changeDetector = inject(ChangeDetectorRef)

  /** Teardown callback for the horizontal wheel/fade listeners on the chip row. */
  private cleanupChipsScroll: (() => void) | null = null

  /**
   * Publishes the detail element once the view exists, and re-checks afterwards
   * so a publish that lands after a strip's check still reaches it (Angular
   * checks this component and its projected strips in one pass, and the
   * strips read the signals in their own checks). The template marks the
   * detail element with a `mol-*` attribute the conformance normalizer drops,
   * the way the strip's own detail holder is found.
   */
  ngAfterViewInit(): void {
    this.publishTrayElements()
    const chips = this.hostEl.querySelector<HTMLElement>(':scope > [data-mol-id="work-card-chips"]')
    if (chips) {
      const syncFade = (): void => {
        const canLeft = chips.scrollLeft > 1
        const canRight = chips.scrollLeft + chips.clientWidth < chips.scrollWidth - 1
        const mask =
          canLeft && canRight
            ? 'linear-gradient(to right, transparent, #000 14px, #000 calc(100% - 14px), transparent)'
            : canLeft
              ? 'linear-gradient(to right, transparent, #000 14px, #000)'
              : canRight
                ? 'linear-gradient(to right, #000, #000 calc(100% - 14px), transparent)'
                : ''
        chips.style.maskImage = mask
        chips.style.webkitMaskImage = mask
      }
      const onWheel = (e: WheelEvent): void => {
        if (chips.scrollWidth <= chips.clientWidth) return
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          chips.scrollLeft += e.deltaY
          e.preventDefault()
        }
      }
      syncFade()
      chips.addEventListener('scroll', syncFade, { passive: true })
      chips.addEventListener('wheel', onWheel, { passive: false })
      const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncFade) : null
      ro?.observe(chips)
      const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncFade) : null
      mo?.observe(chips, { childList: true, subtree: true, characterData: true })
      this.cleanupChipsScroll = () => {
        chips.removeEventListener('scroll', syncFade)
        chips.removeEventListener('wheel', onWheel)
        ro?.disconnect()
        mo?.disconnect()
      }
    }
  }

  /** Detaches scroll/wheel observers when the tray unmounts. */
  ngOnDestroy(): void {
    this.cleanupChipsScroll?.()
    this.cleanupChipsScroll = null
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
}

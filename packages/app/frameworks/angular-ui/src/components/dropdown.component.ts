/**
 * Dropdown family (React parity): Dropdown, DropdownLabel and
 * DropdownSeparator.
 *
 * @module
 */

import { isPlatformBrowser } from '@angular/common'
import {
  afterEveryRender,
  afterNextRender,
  type AfterViewInit,
  ChangeDetectorRef,
  Component,
  type DoCheck,
  effect,
  ElementRef,
  type EmbeddedViewRef,
  EventEmitter,
  inject,
  Injector,
  type OnDestroy,
  Output,
  PLATFORM_ID,
  Renderer2,
  signal,
  TemplateRef,
  ViewChild,
  ViewContainerRef,
} from '@angular/core'

import {
  isElementChild,
  MolPlacement,
  placeContent,
  placeContentBefore,
  placeElement,
  placeElementBefore,
  setElementPresent,
  slotElement,
  type SlotReader,
  usePlacement,
  useRouter,
} from '@molecule/app-angular'
import {
  measureOverlayPosition,
  OverlayLayer,
  readOverlayAnchorWidth,
} from '@molecule/app-overlay-dom'
import type { DropdownItem, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { type HasElement, hostElement } from '../utilities/element.js'
import { ElementLanguage } from '../utilities/element-language.js'
import { nextInstanceId } from '../utilities/ids.js'
import { nodeText } from '../utilities/node-value.js'
import { styleText } from '../utilities/style.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/** A menu position (viewport-independent, as React computes it). */
interface Position {
  /** Top offset in pixels. */
  top: number
  /** Left offset in pixels. */
  left: number
}

/** The dropdown placement values (React's union). */
type DropdownPlacement =
  'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'right'

/** The dropdown alignment values (React's union). */
type DropdownAlign = 'start' | 'center' | 'end'

/**
 * Keeps zoom-in/zoom-out anchored to the menu edge nearest the trigger instead of shifting from center.
 *
 * @param placement - The dropdown placement.
 * @param align - The dropdown alignment.
 * @returns CSS `transform-origin` value.
 */
function dropdownTransformOrigin(placement: DropdownPlacement, align: DropdownAlign): string {
  const horiz = placement.endsWith('-start')
    ? 'left'
    : placement.endsWith('-end')
      ? 'right'
      : align === 'start'
        ? 'left'
        : align === 'end'
          ? 'right'
          : 'center'
  if (placement.startsWith('top')) return `${horiz} bottom`
  if (placement.startsWith('bottom')) return `${horiz} top`
  if (placement === 'left') return 'right center'
  return 'left center'
}

/**
 * Dropdown component.
 *
 * Implements the WAI-ARIA APG menu-button pattern exactly as React does: a
 * single-element `trigger` is adopted as the real control (no wrapper) and
 * cloned with `aria-haspopup`, `aria-expanded`, `aria-controls`, `tabindex`
 * and the open/keyboard handlers; any other trigger (text, several nodes) is
 * wrapped in a `role="button"` fallback container. The menu is rendered into
 * `document.body` (React's portal) and carries the position, width and
 * roving-tabindex behavior.
 *
 * The React root is a FRAGMENT (trigger + portal), so the trigger renders in
 * front of the host (`placeContentBefore` / `placeElementBefore`) and the
 * host itself leaves the DOM. The trigger follows the projected content: an
 * element that replaces it becomes the new trigger, text next to it switches
 * to the fallback wrapper.
 */
@Component({
  selector: 'mol-dropdown',
  standalone: true,
  imports: [MolTemplateOutlet],
  hostDirectives: [MolPlacement],
  inputs: [
    'children',
    'trigger',
    'items',
    'placement',
    'open',
    'align',
    'width',
    'offset',
    'className',
    'style',
    'testId',
    'automationId',
    'disabled',
  ],
  outputs: ['select', 'openChange'],
  template: `<div #fallback role="button" aria-haspopup="menu" [class]="cm().dropdownTrigger">
      <span #triggerCapture><ng-content select="[slot=trigger]"></ng-content></span>
    </div>
    <ng-container #menuAnchor></ng-container
    ><ng-template #menuTpl
      ><div
        [attr.id]="menuId"
        role="menu"
        tabindex="-1"
        [attr.data-state]="positioned() ? 'open' : null"
        [class]="menuClasses()"
        [style]="menuStyleText()"
        [attr.data-testid]="menuTestId()"
        [attr.data-mol-id]="menuAutomationId()"
        (keydown)="handleMenuKeyDown($event)"
      >
        @for (item of items; track keyForItem(item, $index)) {
          @if (item.separator) {
            <div [class]="cm().dropdownSeparator" role="separator"></div>
          } @else {
            <div
              role="menuitem"
              [attr.tabindex]="itemTabIndex($index)"
              [class]="itemClasses(item)"
              (click)="handleItemClick(item)"
              (keydown)="handleItemKeyDown($event, item)"
              [attr.aria-disabled]="item.disabled ? 'true' : null"
              [attr.data-disabled]="item.disabled ? 'true' : null"
            >
              @if (item.icon) {
                <span [class]="cm().dropdownItemIcon">
                  @if (asTemplate(item.icon); as iconTpl) {
                    <ng-container [molTemplateOutlet]="iconTpl"></ng-container>
                  } @else {
                    {{ iconText(item.icon) }}
                  }
                </span>
              }
              <span [class]="cm().dropdownItemLabel">{{ item.label }}</span>
              @if (item.shortcut) {
                <span [class]="cm().dropdownItemShortcut">{{ item.shortcut }}</span>
              }
            </div>
          }
        }
        <ng-content>
          @if (children != null) {
            <ng-container [molTemplateOutlet]="asTemplate(children)"></ng-container
            >{{ nodeText(children) }}
          }
        </ng-content>
      </div></ng-template
    >`,
})
export class Dropdown implements AfterViewInit, DoCheck, OnDestroy, HasElement<HTMLDivElement> {
  /** Content supplied as an input when the consumer projects no children. */
  children?: unknown
  /** Renders string or number children. */
  readonly nodeText = nodeText
  /** Dropdown trigger (node-valued prop). */
  trigger?: unknown
  private entries: DropdownItem<string>[] = []
  /** Menu entries supplied alongside any composed content. */
  get items(): DropdownItem<string>[] {
    return this.entries
  }
  /** An omitted item list leaves the menu available for composed content. */
  set items(value: DropdownItem<string>[] | undefined) {
    this.entries = value ?? []
  }
  /** Menu placement. */
  placement: DropdownPlacement = 'bottom-start'
  /** Whether the dropdown is open (controlled). */
  open?: boolean
  /** Menu alignment. */
  align: DropdownAlign = 'start'
  /** Menu width (`trigger`, `auto`, a number of pixels or a CSS length). */
  width?: 'trigger' | 'auto' | number | string
  /** Gap in pixels between the trigger and the menu. Defaults to `4`. */
  offset = 4
  /** Extra classes for the menu. */
  className?: string
  /** Inline style object for the menu (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid` (the menu's becomes `${testId}-menu`). */
  testId?: string
  /** `data-mol-id` (the menu's becomes `${automationId}-menu`). */
  automationId?: string
  /** A disabled dropdown never opens and its trigger is disabled (React's `disabled`). */
  disabled?: boolean

  /** Fires with the selected item's value (React's `onSelect`). */
  @Output() readonly select = new EventEmitter<string>()
  /** Fires whenever the open state changes (React's `onOpenChange`). */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** The trigger projection capture point (removed once the trigger is adopted). */
  @ViewChild('triggerCapture') triggerCapture?: ElementRef<HTMLSpanElement>
  /** React's fallback `role="button"` wrapper, for a trigger that is not one element. */
  @ViewChild('fallback') fallback?: ElementRef<HTMLDivElement>
  /** The menu's view anchor. */
  @ViewChild('menuAnchor', { read: ViewContainerRef }) menuAnchor?: ViewContainerRef
  /** The menu markup template. */
  @ViewChild('menuTpl') menuTpl?: TemplateRef<unknown>

  /** The generated menu id (the normalizer renumbers it). */
  readonly menuId = nextInstanceId()
  /** The uncontrolled open state. */
  private readonly internalOpen = signal(false)
  /** The roving-tabindex active item index (-1 when closed). */
  private readonly activeIndex = signal(-1)
  /** The menu position (React's state, initial `{0,0}`). */
  private readonly position = signal<Position>({ top: 0, left: 0 })
  /** Whether the menu has been measured and positioned against its trigger. */
  private readonly positioned = signal(false)

  /** Router state; a route change closes the menu (React's effect). */
  readonly router = useRouter()

  private readonly el = inject(ElementRef)
  private readonly inner = signal<HTMLDivElement | null>(null)
  /** The element a caller's ref receives: the menu, or `null` while closed. */
  readonly element = this.inner.asReadonly()
  private readonly renderer = inject(Renderer2)
  private readonly layer = new OverlayLayer()
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID))
  private readonly cdr = inject(ChangeDetectorRef)
  /** Schedules the deferred focus moves from the change-detection hooks. */
  private readonly injector = inject(Injector)
  private readonly host: HTMLElement = this.el.nativeElement
  /** The adopted trigger element (cloned element or fallback wrapper). */
  private triggerEl: HTMLElement | SVGElement | null = null
  /** The trigger's own `data-testid`/`data-mol-id`, kept when the caller sets none (React's cloneElement). */
  private triggerOwnTestId: string | null = null
  private triggerOwnMolId: string | null = null
  /** Whether the cloned trigger was disabled itself: a dropdown that is enabled again leaves it so. */
  private triggerOwnDisabled = false
  /** Whether the adopted trigger is the fallback `role="button"` wrapper (not a cloned element). */
  private triggerIsFallback = false
  /** The cloned trigger's own `tabindex`, restored when it stops being the trigger. */
  private triggerOwnTabindex: string | null = null
  /** The trigger's click and keydown listeners. */
  private triggerListeners: (() => void)[] = []
  /** The menu's embedded view, while open. */
  private menuView?: EmbeddedViewRef<unknown>
  /** The portal menu element, while open. */
  private menuEl: HTMLDivElement | null = null
  private lastOpen = false
  private lastPlacement: DropdownPlacement = 'bottom-start'
  private lastAlign: DropdownAlign = 'start'
  private lastOffset = 4
  private menuWidth: number | string | undefined
  /** The route (path and query) the menu last saw; `null` until the first check. */
  private lastRoute: string | null = null
  /** Which end a keyboard open focuses (`first`, or `last` for ArrowUp). */
  private pendingOpenFocus: 'first' | 'last' = 'first'
  /** The menu item element `focusActive` put DOM focus on last. */
  private focusedItemEl: HTMLElement | null = null
  /** The `items` the previous view check rendered; focus is restored only after they change. */
  private checkedItems: DropdownItem<string>[] | null = null
  /** Whether `focusedItemEl` held DOM focus before this check updated the view. */
  private itemHadFocus = false
  /** Closes the menu when the route (path or query) changes; mounting is not a route change. */
  private readonly routeEffect = effect(() => {
    const location = this.router.location()
    const key = `${location.pathname}${location.search}`
    if (key === this.lastRoute) return
    const mounting = this.lastRoute === null
    this.lastRoute = key
    if (!mounting) this.setOpen(false)
  })

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Narrows a node-valued prop to a TemplateRef.
   *
   * @param value - The prop value.
   * @returns The template, or null.
   */
  asTemplate(value: unknown): TemplateRef<unknown> | null {
    return value instanceof TemplateRef ? value : null
  }

  /**
   * The key React renders a menu item with (`key={item.separator ?
   * \`separator-${index}\` : item.value}`); `@for` tracks it, so a node
   * survives an items update whose key is unchanged and moves on a reorder.
   *
   * @param item - The menu item.
   * @param index - The item's index in `items`.
   * @returns The React key.
   */
  keyForItem(item: DropdownItem<string>, index: number): string {
    return item.separator ? `separator-${index}` : item.value
  }

  /**
   * A plain-string node value's text (React renders strings as text).
   *
   * @param value - The prop value.
   * @returns The text, or empty.
   */
  iconText(value: unknown): string {
    return typeof value === 'string' ? value : ''
  }

  /**
   * Whether the menu is open (controlled prop or uncontrolled state).
   * @returns The open state.
   */
  isOpen(): boolean {
    // A disabled dropdown never opens, whatever `open` says (React's `isOpen`).
    if (this.disabled) return false
    return this.open !== undefined ? this.open : this.internalOpen()
  }

  /**
   * React's `setOpen`: writes internal state when uncontrolled and always
   * emits `openChange`.
   *
   * @param open - The new open state.
   */
  setOpen(open: boolean): void {
    if (this.open === undefined) this.internalOpen.set(open)
    this.openChange.emit(open)
    // The open state drives menu creation in ngDoCheck, so this view must be
    // re-checked even when no template binding reads the state directly.
    this.cdr.markForCheck()
  }

  /**
   * The menu class list.
   * @returns The class string.
   */
  menuClasses(): string {
    return this.cm().cn(this.cm().dropdownContent, this.className)
  }

  /**
   * The menu `data-testid`.
   * @returns `${testId}-menu`, or null.
   */
  menuTestId(): string | null {
    return this.testId ? `${this.testId}-menu` : null
  }

  /**
   * The menu `data-mol-id`.
   * @returns `${automationId}-menu`, or null.
   */
  menuAutomationId(): string | null {
    return this.automationId ? `${this.automationId}-menu` : null
  }

  /**
   * The menu's inline style, React's object serialized.
   * @returns The style attribute text, or null.
   */
  menuStyleText(): string | null {
    const isPositioned = this.positioned()
    return styleText({
      ...this.style,
      position: 'absolute',
      top: this.position().top,
      left: this.position().left,
      width: this.menuWidth,
      zIndex: 50,
      transformOrigin: dropdownTransformOrigin(this.placement, this.align),
      visibility: isPositioned ? undefined : 'hidden',
      pointerEvents: isPositioned ? undefined : 'none',
    })
  }

  /**
   * The item class list.
   * @param item - The item.
   * @returns The class string.
   */
  itemClasses(item: DropdownItem<string>): string {
    return this.cm().cn(this.cm().dropdownItem, item.disabled && this.cm().dropdownItemDisabled)
  }

  /**
   * The roving tabindex for an item.
   * @param index - The item's index.
   * @returns -1 for a disabled item, 0 for the active one, else -1.
   */
  itemTabIndex(index: number): number {
    const item = this.items[index]
    if (item?.disabled) return -1
    return index === this.activeIndex() ? 0 : -1
  }

  /**
   * Item click: selects and closes unless disabled (React's `handleClick`).
   *
   * @param item - The clicked item.
   */
  handleItemClick(item: DropdownItem<string>): void {
    if (item.disabled) return
    this.select.emit(item.value)
    this.closeAndRefocusTrigger()
  }

  /**
   * Item Enter/Space selects like a click (React's `handleKeyDown`).
   *
   * @param event - The key event.
   * @param item - The item.
   */
  handleItemKeyDown(event: KeyboardEvent, item: DropdownItem<string>): void {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    this.handleItemClick(item)
  }

  /**
   * The menu keydown handler: Arrow/Home/End roving, Tab closes.
   *
   * @param event - The key event.
   */
  handleMenuKeyDown(event: KeyboardEvent): void {
    const focusable = this.focusableIndexes()
    if (focusable.length === 0) return
    const currentPos = focusable.indexOf(this.activeIndex())
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        this.activeIndex.set(focusable[(currentPos + 1 + focusable.length) % focusable.length])
        this.focusActive()
        break
      case 'ArrowUp':
        event.preventDefault()
        this.activeIndex.set(focusable[(currentPos - 1 + focusable.length) % focusable.length])
        this.focusActive()
        break
      case 'Home':
        event.preventDefault()
        this.activeIndex.set(focusable[0])
        this.focusActive()
        break
      case 'End':
        event.preventDefault()
        this.activeIndex.set(focusable[focusable.length - 1])
        this.focusActive()
        break
      case 'Tab':
        this.handleClose()
        break
      default:
        break
    }
  }

  /**
   * The trigger click: toggles the menu (React's `handleTriggerClick`).
   */
  handleTriggerClick(): void {
    if (this.disabled) return
    if (!this.isOpen()) this.pendingOpenFocus = 'first'
    this.setOpen(!this.isOpen())
  }

  /**
   * The trigger keydown: Enter/Space/ArrowDown open to the first item,
   * ArrowUp to the last (React's `handleTriggerKeyDown`).
   *
   * @param event - The key event.
   */
  handleTriggerKeyDown(event: KeyboardEvent): void {
    if (this.disabled) return
    switch (event.key) {
      case 'Enter':
      case ' ':
        event.preventDefault()
        this.pendingOpenFocus = 'first'
        this.setOpen(true)
        break
      case 'ArrowDown':
        event.preventDefault()
        this.pendingOpenFocus = 'first'
        this.setOpen(true)
        break
      case 'ArrowUp':
        event.preventDefault()
        this.pendingOpenFocus = 'last'
        this.setOpen(true)
        break
      default:
        break
    }
  }

  /**
   * Closes the menu without moving focus (React's `handleClose`).
   */
  handleClose(): void {
    this.setOpen(false)
  }

  /**
   * Closes the menu and returns focus to the trigger (React's
   * `closeAndRefocusTrigger`).
   */
  closeAndRefocusTrigger(): void {
    this.handleClose()
    this.triggerEl?.focus()
  }

  /** Reconciles the menu once the view queries exist. */
  ngAfterViewInit(): void {
    this.syncMenu()
  }

  /**
   * Reconciles menu creation/destruction and the trigger's ARIA state on
   * every pass (props steps and state changes both land here).
   */
  ngDoCheck(): void {
    // Before the view (and its `@for`) updates: note whether the item still has focus.
    this.itemHadFocus =
      this.focusedItemEl !== null &&
      this.focusedItemEl.ownerDocument.activeElement === this.focusedItemEl
    this.syncMenu()
  }

  /** Removes the document listeners and the menu view (unmount). */
  ngOnDestroy(): void {
    this.release()
    this.destroyMenu()
  }

  /**
   * Renders the trigger in front of the host and makes it the real control,
   * like React's cloneElement: a single projected element is the trigger
   * itself; anything else renders inside the fallback `role="button"`
   * wrapper. Runs whenever the projected trigger changes.
   *
   * @param hasContent - The slot reader `usePlacement` passes.
   */
  private placeTrigger(hasContent: SlotReader): void {
    const capture = this.triggerCapture?.nativeElement
    const fallback = this.fallback?.nativeElement
    if (!capture || !fallback) return
    const children = hasContent.nodes(capture)
    const single = children.length === 1 && isElementChild(children[0]!)
    if (single) {
      placeContentBefore(capture, this.host)
      setElementPresent(fallback, false)
    } else {
      placeElementBefore(fallback, this.host)
      placeContent(capture, fallback)
    }
    setElementPresent(capture, false)
    setElementPresent(this.host, false)
    const element = single ? slotElement(children[0]!) : null
    // Any element, an SVG icon included: React clones whatever element it is given.
    const only = element instanceof HTMLElement || element instanceof SVGElement ? element : null
    // A `*molLazy` trigger is adopted once it is stamped: its stamp runs this again.
    if (single && only === null) return
    this.adopt(only ?? fallback, only === null)
  }

  /**
   * Makes `target` the trigger: listens to it and applies the clone's
   * attributes. The previous trigger gets its own attributes back.
   *
   * @param target - The projected element, or the fallback wrapper.
   * @param isFallback - Whether `target` is the fallback wrapper.
   */
  private adopt(target: HTMLElement | SVGElement, isFallback: boolean): void {
    if (target !== this.triggerEl) {
      this.release()
      this.triggerEl = target
      this.triggerIsFallback = isFallback
      this.triggerOwnTestId = isFallback ? null : target.getAttribute('data-testid')
      this.triggerOwnMolId = isFallback ? null : target.getAttribute('data-mol-id')
      this.triggerOwnDisabled = !isFallback && target.hasAttribute('disabled')
      this.triggerOwnTabindex = isFallback ? null : target.getAttribute('tabindex')
      this.triggerListeners = [
        this.renderer.listen(target, 'click', () => this.handleTriggerClick()),
        this.renderer.listen(target, 'keydown', (event: KeyboardEvent) =>
          this.handleTriggerKeyDown(event),
        ),
      ]
    }
    this.syncTrigger()
    if (this.menuEl && this.isOpen() && !this.positioned()) {
      this.updatePosition()
      this.menuView?.detectChanges()
    }
  }

  /** Stops listening to the trigger and gives a cloned element its own attributes back. */
  private release(): void {
    for (const off of this.triggerListeners) off()
    this.triggerListeners = []
    const old = this.triggerEl
    this.triggerEl = null
    if (!old || this.triggerIsFallback) return
    for (const name of ['aria-haspopup', 'aria-expanded', 'aria-controls']) {
      this.renderer.removeAttribute(old, name)
    }
    const own: [string, string | null][] = [
      ['tabindex', this.triggerOwnTabindex],
      ['data-testid', this.triggerOwnTestId],
      ['data-mol-id', this.triggerOwnMolId],
      ['disabled', this.triggerOwnDisabled ? '' : null],
    ]
    for (const [name, value] of own) {
      if (value === null) this.renderer.removeAttribute(old, name)
      else this.renderer.setAttribute(old, name, value)
    }
  }

  /** The non-separator, non-disabled item indexes (React's `focusableItemIndexes`). */
  private focusableIndexes(): number[] {
    const out: number[] = []
    this.items.forEach((item, index) => {
      if (!item.separator && !item.disabled) out.push(index)
    })
    return out
  }

  /**
   * The menu element's `[role="menuitem"]` elements, in DOM order.
   * @returns The item elements.
   */
  private itemElements(): HTMLElement[] {
    if (!this.menuEl) return []
    return Array.from(this.menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  }

  /**
   * The DOM element for an item index (separators have none).
   * @param index - The item index in `items`.
   * @returns The element, or null.
   */
  private elementForIndex(index: number): HTMLElement | null {
    let position = 0
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].separator) continue
      if (i === index) return this.itemElements()[position] ?? null
      position += 1
    }
    return null
  }

  /** Moves DOM focus to the roving-tabindex active item (React's focus effect). */
  private focusActive(): void {
    if (!this.isOpen() || this.activeIndex() < 0) return
    const el = this.elementForIndex(this.activeIndex())
    el?.focus()
    this.focusedItemEl = el
  }

  /**
   * Registers the focus restore as an after-render write: React's keyed
   * reconciliation moves the focused menu item's node without detaching it, so
   * its DOM focus survives an items update, while `@for` detaches the views it
   * moves and drops focus to the body. After an items update, while the menu is
   * open, the item that had focus before the update gets it back — after the
   * render, so a `focusin` listener's state change renders. Focus the user
   * moved elsewhere stays there, as in React.
   */
  constructor() {
    usePlacement((hasContent) => this.placeTrigger(hasContent))
    afterEveryRender({ write: () => this.restoreItemFocus() })
  }

  /** Puts focus back on the item that held it, only after its items changed. */
  private restoreItemFocus(): void {
    const itemsChanged = this.items !== this.checkedItems
    this.checkedItems = this.items
    if (!this.isOpen()) {
      this.focusedItemEl = null
      return
    }
    if (!itemsChanged || !this.itemHadFocus || !this.menuEl) return
    const restore = this.focusedItemEl
    // An element outside this component: the menu lives in document.body.
    if (restore?.isConnected && restore.ownerDocument.activeElement !== restore) restore.focus()
  }

  /**
   * Reconciles everything React's render + effects derive from state: the
   * trigger ARIA attributes, menu creation/destruction, the active item and
   * the position update.
   */
  private syncMenu(): void {
    const open = this.browser && this.isOpen()
    if (open) {
      // The menu view can only be created once the view queries resolve
      // (ngAfterViewInit), so creation is keyed on its absence, not on an
      // open-state transition.
      if (!this.menuEl) this.openMenu()
      else if (
        this.placement !== this.lastPlacement ||
        this.align !== this.lastAlign ||
        this.offset !== this.lastOffset ||
        !this.positioned()
      ) {
        this.updatePosition()
      }
      this.updateMenuWidth()
      this.layer.sync({
        open,
        kind: 'popover',
        surface: { current: this.menuEl },
        anchor: { current: this.triggerEl },
        dismissKey: true,
        outside: {
          inside: [{ current: this.triggerEl }, { current: this.menuEl }],
          phase: 'start',
        },
        onDismiss: (reason) =>
          reason === 'outside' ? this.handleClose() : this.closeAndRefocusTrigger(),
      })
    } else if (this.menuEl) {
      this.destroyMenu()
    }
    this.lastOpen = open
    this.lastPlacement = this.placement
    this.lastAlign = this.align
    this.lastOffset = this.offset
    this.syncTrigger()
  }

  /** Creates the menu view, moves it into `document.body` and starts the effects. */
  private openMenu(): void {
    const anchor = this.menuAnchor
    const template = this.menuTpl
    if (!this.menuEl && anchor && template) {
      this.positioned.set(false)
      const view = anchor.createEmbeddedView(template)
      this.menuView = view
      // Run the first view check before appending to document.body so the menu
      // enters the DOM hidden (`visibility: hidden`, no `data-state="open"`)
      // until synchronous measurement runs below.
      view.detectChanges()
      const root = view.rootNodes.find((node: Node) => node.nodeType === 1) as
        HTMLDivElement | undefined
      if (root) {
        this.menuEl = root
        placeElement(root, (this.triggerEl?.ownerDocument ?? root.ownerDocument).body)
        this.inner.set(root)
      }
    }
    this.updateMenuWidth()
    // React's open-transition effect: focus the first (or last) item.
    const focusable = this.focusableIndexes()
    if (focusable.length > 0) {
      this.activeIndex.set(
        this.pendingOpenFocus === 'last' ? focusable[focusable.length - 1] : focusable[0],
      )
    }
    this.pendingOpenFocus = 'first'
    // Measure synchronously before paint so the menu appears at its anchored
    // coordinates immediately without waiting for requestAnimationFrame.
    this.updatePosition()
    this.menuView?.detectChanges()
    // The menu can be created from a change-detection hook (the open state is
    // reconciled in ngDoCheck), so the focus runs after the check: a `focusin`
    // listener's state change made during it is never rendered.
    afterNextRender(() => this.focusActive(), { injector: this.injector })
    this.syncTrigger()
  }

  /** Destroys the menu view (moving its DOM back under the host first). */
  private destroyMenu(): void {
    this.layer.release()
    this.positioned.set(false)
    this.position.set({ top: 0, left: 0 })
    this.activeIndex.set(-1)
    if (this.menuEl) placeElement(this.menuEl, null)
    this.menuView?.destroy()
    this.menuView = undefined
    this.menuEl = null
    this.inner.set(null)
  }

  /** React's menu width: the trigger width, a number, or the raw value. */
  private updateMenuWidth(): void {
    this.menuWidth =
      this.width === 'trigger'
        ? this.triggerEl
          ? readOverlayAnchorWidth(this.triggerEl)
          : undefined
        : this.width
  }

  /** Measures the trigger and menu and updates the position (React's `updatePosition`). */
  private updatePosition(): void {
    if (!this.triggerEl || !this.menuEl) return
    const { top, left } = measureOverlayPosition(this.triggerEl, this.menuEl, {
      placement: this.placement,
      align: this.align,
      offset: this.offset ?? 4,
      padding: 0,
      collision: 'none',
    })
    this.position.set({ top, left })
    this.updateMenuWidth()
    this.positioned.set(true)
  }

  /** Applies React's cloned-trigger attributes to the adopted trigger. */
  private syncTrigger(): void {
    const target = this.triggerEl
    if (!target) return
    const open = this.isOpen()
    if (this.triggerIsFallback) {
      // The fallback wrapper: React's own attributes (it is not a clone).
      this.renderer.setAttribute(target, 'tabindex', this.disabled ? '-1' : '0')
    } else if (!target.hasAttribute('tabindex')) {
      this.renderer.setAttribute(target, 'tabindex', '0')
    }
    if (this.triggerIsFallback) {
      if (this.disabled) this.renderer.setAttribute(target, 'aria-disabled', 'true')
      else this.renderer.removeAttribute(target, 'aria-disabled')
    } else if (this.disabled || this.triggerOwnDisabled) {
      // A disabled dropdown disables its (cloned) trigger, whatever element it is (the
      // attribute is what a button's disabled property reflects).
      this.renderer.setAttribute(target, 'disabled', '')
    } else {
      // Enabled again: the trigger is back to its own state, as React's clone is.
      this.renderer.removeAttribute(target, 'disabled')
    }
    this.renderer.setAttribute(target, 'aria-haspopup', 'menu')
    this.renderer.setAttribute(target, 'aria-expanded', open ? 'true' : 'false')
    if (open) this.renderer.setAttribute(target, 'aria-controls', this.menuId)
    else this.renderer.removeAttribute(target, 'aria-controls')
    // React only writes these when the caller gave one; otherwise the trigger's own survive.
    const testId = this.testId !== undefined ? this.testId : this.triggerOwnTestId
    if (testId === null) this.renderer.removeAttribute(target, 'data-testid')
    else this.renderer.setAttribute(target, 'data-testid', testId)
    const molId = this.automationId !== undefined ? this.automationId : this.triggerOwnMolId
    if (molId === null) this.renderer.removeAttribute(target, 'data-mol-id')
    else this.renderer.setAttribute(target, 'data-mol-id', molId)
  }
}

/**
 * DropdownLabel component: a group label inside a menu.
 */
@Component({
  selector: 'div[mol-dropdown-label]',
  standalone: true,
  hostDirectives: [{ directive: ElementLanguage, inputs: ['lang'] }],
  inputs: ['className'],
  host: {
    '[class]': 'classes()',
  },
  template: `<ng-content></ng-content>`,
})
export class DropdownLabel implements HasElement<HTMLDivElement> {
  private readonly host: ElementRef<HTMLDivElement> = inject(ElementRef)
  /** The element a caller's ref receives: the host `<div>`. */
  readonly element = hostElement(this.host)

  /** Extra classes. */
  className?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().dropdownLabel, this.className)
  }
}

/**
 * DropdownSeparator component: a dividing rule inside a menu.
 */
@Component({
  selector: 'div[mol-dropdown-separator]',
  standalone: true,
  inputs: ['className'],
  host: {
    '[class]': 'classes()',
    role: 'separator',
  },
  template: ``,
})
export class DropdownSeparator implements HasElement<HTMLDivElement> {
  private readonly host: ElementRef<HTMLDivElement> = inject(ElementRef)
  /** The element a caller's ref receives: the host `<div>`. */
  readonly element = hostElement(this.host)

  /** Extra classes. */
  className?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().dropdownSeparator, this.className)
  }
}

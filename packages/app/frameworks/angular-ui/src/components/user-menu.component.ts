/**
 * UserMenu component (React parity): an avatar trigger that opens the app's
 * settings panel in a drawer.
 *
 * @module
 */

import {
  Component,
  effect,
  ElementRef,
  EventEmitter,
  inject,
  type OnInit,
  Output,
  signal,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  placeElementBefore,
  setElementPresent,
  usePlacement,
  useRouter,
  useTranslation,
} from '@molecule/app-angular'
import type { IconName } from '@molecule/app-icons'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { Button } from './button.component.js'
import { Icon } from './icon.component.js'
import { Modal } from './modal.component.js'
import { PanelCloseProvider } from './panel-close.component.js'

/**
 * Props for {@link UserMenu} (React's `UserMenuProps`, in Angular's form).
 * The panel content is projected content, so it has no member.
 */
export interface UserMenuProps {
  /** i18n key for the trigger's aria-label (default `userMenu.open`). */
  ariaLabelKey?: string
  /** Fallback aria-label (default `Open user menu`). */
  ariaLabelDefault?: string
  /** Icon name for the trigger (default `user`). */
  triggerIcon?: IconName
  /** Pixel size for the trigger icon (default 20). */
  triggerIconSize?: number
  /** `data-mol-id` for the trigger (default `user-menu`). */
  dataMolId?: string
  /** Extra classes composed onto the trigger. */
  className?: string
  /** Whether the trigger is disabled. */
  disabled?: boolean
  /** Overrides the trigger click (called instead of opening the panel). */
  onClick?: (event: MouseEvent) => void
  /**
   * Controlled open state for the drawer. When provided, the parent owns
   * whether the drawer is open and receives toggle/dismiss notifications
   * via {@link onOpenChange}. Omit to let `UserMenu` manage open state
   * internally (including auto-closing on route changes).
   */
  open?: boolean
  /** Initial open state when uncontrolled. Defaults to `false`. */
  defaultOpen?: boolean
  /**
   * Called whenever the user opens or dismisses the drawer (trigger click,
   * backdrop/escape close, or `usePanelClose()`). Works in both controlled
   * and uncontrolled modes. In Angular, bind via `(openChange)`.
   */
  onOpenChange?: (open: boolean) => void
  /** Which side the panel opens from (default `right`). */
  side?: 'left' | 'right'
  /**
   * Heading displayed in the drawer's top bar beside the close button.
   * Defaults to localized `"Settings"` so the close button sits in its own
   * non-overlapping header row above the scrollable panel sections.
   */
  title?: string
}

/**
 * UserMenu component.
 *
 * React's root is a FRAGMENT (the trigger button plus a drawer), so the trigger
 * button renders in front of the host (`placeElementBefore`) and the host
 * itself leaves the DOM — the rendered tree and focus paths match
 * React's (a route change must restore focus to the trigger). The panel
 * content is projected inside the drawer through `PanelCloseProvider`.
 */
@Component({
  selector: 'mol-user-menu',
  standalone: true,
  imports: [Button, Icon, Modal, PanelCloseProvider],
  hostDirectives: [MolPlacement],
  inputs: [
    'ariaLabelKey',
    'ariaLabelDefault',
    'triggerIcon',
    'triggerIconSize',
    'dataMolId',
    'className',
    'disabled',
    'onClick',
    'open',
    'defaultOpen',
    'side',
    'title',
  ],
  outputs: ['openChange'],
  template: `<button
      #trigger
      mol-button
      [variant]="'ghost'"
      [size]="'icon'"
      [className]="triggerClasses()"
      [disabled]="!!disabled"
      (click)="handleTriggerClick($event)"
      [attr.aria-label]="ariaLabel()"
      [attr.data-mol-id]="dataMolId"
    >
      <svg
        mol-icon-root
        [name]="triggerIcon ?? 'user'"
        [size]="triggerIconSize ?? 20"
      ></svg></button
    ><mol-modal
      [open]="isOpen()"
      (close)="setOpen(false)"
      [title]="drawerTitle()"
      [className]="drawerClasses()"
      ><mol-panel-close-provider [close]="closePanel"
        ><ng-content></ng-content></mol-panel-close-provider
    ></mol-modal>`,
})
export class UserMenu implements OnInit {
  /** i18n key for the trigger's aria-label (default `userMenu.open`). */
  ariaLabelKey?: UserMenuProps['ariaLabelKey']
  /** Fallback aria-label (default `Open user menu`). */
  ariaLabelDefault?: UserMenuProps['ariaLabelDefault']
  /** Icon name for the trigger (default `user`). */
  triggerIcon?: UserMenuProps['triggerIcon']
  /** Pixel size for the trigger icon (default 20). */
  triggerIconSize?: UserMenuProps['triggerIconSize']
  /** `data-mol-id` for the trigger (default `user-menu`). */
  dataMolId?: UserMenuProps['dataMolId'] = 'user-menu'
  /** Extra classes composed onto the trigger. */
  className?: UserMenuProps['className']
  /** Whether the trigger is disabled. */
  disabled?: UserMenuProps['disabled']
  /** Overrides the trigger click (called instead of opening the panel). */
  onClick?: UserMenuProps['onClick']
  /** Controlled open state for the drawer. */
  open?: UserMenuProps['open']
  /** Initial open state when uncontrolled. Defaults to `false`. */
  defaultOpen?: UserMenuProps['defaultOpen'] = false
  /** Which side the panel opens from (default `right`). */
  side?: UserMenuProps['side'] = 'right'
  /** Heading displayed in the drawer's top bar beside the close button. */
  title?: UserMenuProps['title']

  /** Fires whenever the user opens or dismisses the drawer (React's `onOpenChange`). */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** Uncontrolled drawer open state. */
  private readonly uncontrolledOpen = signal(false)
  /** The route (path and query) last seen; `null` until mount. */
  private lastRoute: string | null = null
  /** Router state: a route change closes an uncontrolled drawer (React's effect). */
  readonly router = useRouter()

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

  /** The trigger button (adopted beside the host). */
  @ViewChild('trigger', { read: ElementRef }) trigger?: ElementRef<HTMLButtonElement>

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    usePlacement(() => {
      const trigger = this.trigger?.nativeElement
      if (!trigger) return
      placeElementBefore(trigger, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  private readonly routeEffect = effect(() => {
    const location = this.router.location()
    const key = `${location.pathname}${location.search}`
    if (key === this.lastRoute) return
    const mounting = this.lastRoute === null
    this.lastRoute = key
    if (!mounting && this.open === undefined) {
      this.uncontrolledOpen.set(false)
    }
  })

  /** Seeds uncontrolled open state from `defaultOpen` once inputs are set. */
  ngOnInit(): void {
    if (this.defaultOpen) {
      this.uncontrolledOpen.set(true)
    }
  }

  /**
   * Whether the drawer is currently open (controlled `open` or uncontrolled state).
   * @returns True when open.
   */
  isOpen(): boolean {
    return this.open !== undefined ? this.open : this.uncontrolledOpen()
  }

  /**
   * Updates uncontrolled open state (when uncontrolled) and notifies `openChange`.
   *
   * @param next - The next open state.
   */
  setOpen(next: boolean): void {
    if (this.open === undefined) this.uncontrolledOpen.set(next)
    this.openChange.emit(next)
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The trigger's accessible label.
   * @returns The label text.
   */
  ariaLabel(): string {
    return this.i18n.t(
      this.ariaLabelKey ?? 'userMenu.open',
      {},
      {
        defaultValue: this.ariaLabelDefault ?? 'Open user menu',
      },
    )
  }

  /**
   * The drawer heading shown beside the close button.
   * @returns The localized drawer title.
   */
  drawerTitle(): string {
    return this.title ?? this.i18n.t('nav.settings', {}, { defaultValue: 'Settings' })
  }

  /**
   * The trigger's class list (a 40x40 minimum target plus the caller's classes).
   * @returns The class string.
   */
  triggerClasses(): string {
    return this.cm().cn(this.cm().minH(10), this.cm().minW(10), this.className)
  }

  /**
   * The drawer's class list (side-aware).
   * @returns The class string.
   */
  drawerClasses(): string {
    return this.side === 'left'
      ? this.cm().cn(this.cm().drawer, this.cm().drawerLeft)
      : this.cm().drawer
  }

  /** Closes the drawer (the panel-close context's callback). */
  closePanel = (): void => {
    this.setOpen(false)
  }

  /**
   * Opens the drawer unless a custom click handler intercepts (React passes
   * the handler straight to the button, so it receives the click event).
   *
   * @param event - The click event.
   */
  handleTriggerClick(event: MouseEvent): void {
    if (this.onClick) this.onClick(event)
    else this.setOpen(true)
  }
}

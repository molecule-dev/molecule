/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 *
 * Angular counterpart of `@molecule/app-ide-react`'s `ChatWorkTrayItem`.
 *
 * @module
 */

import { Component, effect, ElementRef, inject, type OnDestroy, untracked } from '@angular/core'

import { MolPlacement, placeElement, setElementPresent, usePlacement } from '@molecule/app-angular'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { styleText } from '@molecule/app-ui-angular'

import { ChatWorkTrayContext } from '../parts/work-card.component.js'

/** Inline layout matching React's `ChatWorkTrayItem` span wrapper. */
const ITEM_STYLE = styleText({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  flexShrink: 0,
})

/** Props for {@link ChatWorkTrayItem}. */
export interface ChatWorkTrayItemProps {
  /** Chip or status control rendered inside the chat work tray above the composer. */
  children?: unknown
  /** Additional classes applied to the item wrapper. */
  className?: string
}

/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 */
@Component({
  selector: 'span[mol-chat-work-tray-item]',
  standalone: true,
  inputs: ['className'],
  hostDirectives: [MolPlacement],
  host: {
    'data-mol-id': 'chat-work-tray-item',
    '[class]': 'itemClass()',
    '[attr.style]': 'itemStyle',
  },
  template: `<ng-content />`,
})
export class ChatWorkTrayItem implements ChatWorkTrayItemProps, OnDestroy {
  /** Additional classes applied to the item wrapper. */
  className?: string

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** Inline flex layout style matching React's wrapper span. */
  protected readonly itemStyle = ITEM_STYLE

  /** Enclosing `ChatPanel`'s work-tray host context, or `null` standalone. */
  private readonly host = inject(ChatWorkTrayContext)

  /** This component's host `<span>` element. */
  private readonly hostEl = inject(ElementRef).nativeElement as HTMLElement

  /** Cleanup handle for the active work-tray registration, if any. */
  private unregisterItem: (() => void) | null = null

  constructor() {
    effect((onCleanup) => {
      const active = this.host?.active() ?? false
      if (!active || !this.host) return
      const unregister = untracked(() => this.host!.registerItem())
      this.unregisterItem = unregister
      onCleanup(() => {
        if (this.unregisterItem === unregister) {
          this.unregisterItem = null
          unregister()
        }
      })
    })

    usePlacement(() => {
      if (!this.host || !this.host.active()) {
        placeElement(this.hostEl, null)
        return
      }
      const target = this.host.trayEl()
      if (target) placeElement(this.hostEl, target)
      else setElementPresent(this.hostEl, false)
    })
  }

  /** Restores the host before removal and unregisters from the work tray. */
  ngOnDestroy(): void {
    setElementPresent(this.hostEl, true)
    const unregister = this.unregisterItem
    if (unregister) {
      this.unregisterItem = null
      unregister()
    }
  }

  /**
   * Merged classes for the item wrapper.
   * @returns The resolved class string (empty omits the attribute).
   */
  protected itemClass(): string {
    return this.cm.cn(this.className)
  }
}

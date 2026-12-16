/**
 * Host context provided by `ChatPanel` so child `<ChatWorkTrayItem>` elements
 * can register themselves (opening the work tray above the composer) and
 * teleport their chips directly into the tray's chip row.
 *
 * Vue counterpart of `@molecule/app-ide-react`'s `ChatWorkTrayContext`.
 *
 * @module
 */

import type { InjectionKey, Ref } from 'vue'

/**
 * Host context provided by `ChatPanel` so child `<ChatWorkTrayItem>` elements
 * can register themselves (opening the work tray above the composer) and
 * teleport their chips directly into the tray's chip row.
 */
export interface ChatWorkTrayHostValue {
  /** Mount container inside `WorkCard`'s chip row while visible, else `null`. */
  trayEl: Ref<HTMLElement | null>
  /** Registers one mounted item; returns the cleanup unregister callback. */
  registerItem: () => () => void
}

/** Provided by `ChatPanel`; absent outside a `ChatPanel`. */
export const ChatWorkTrayContext: InjectionKey<ChatWorkTrayHostValue> =
  Symbol('ChatWorkTrayContext')

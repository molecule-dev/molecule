// hotkeys-js is a global singleton; the provider binds into it. Importing it
// here lets us fully reset global bindings + scope between tests.
import hotkeys from 'hotkeys-js'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { KeyboardShortcutsProvider } from '@molecule/app-keyboard-shortcuts'

import { createProvider, provider } from '../index.js'

/**
 * Dispatches a real `keydown` (and matching `keyup`) so hotkeys-js's document
 * listener runs its combo matching against the registered shortcuts.
 *
 * @param init - KeyboardEvent init (e.g. `{ key: 's', ctrlKey: true }`).
 * @param target - Element to dispatch from (defaults to `document`). Dispatching
 *   from an `<input>` exercises hotkeys-js's built-in input guard.
 * @returns The dispatched keydown event (inspect `defaultPrevented`).
 */
function pressKey(init: KeyboardEventInit, target: EventTarget = document): KeyboardEvent {
  const keydown = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  target.dispatchEvent(keydown)
  target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, ...init }))
  return keydown
}

afterEach(() => {
  // Clear every hotkeys-js binding and restore the default scope so global
  // singleton state never leaks between tests.
  hotkeys.unbind()
  hotkeys.setScope('all')
  document.body.innerHTML = ''
})

describe('@molecule/app-keyboard-shortcuts-hotkeys', () => {
  describe('provider', () => {
    it('should export a default provider instance', () => {
      expect(provider).toBeDefined()
      expect(provider.name).toBe('hotkeys')
    })

    it('should conform to KeyboardShortcutsProvider interface', () => {
      const p: KeyboardShortcutsProvider = provider
      expect(typeof p.register).toBe('function')
      expect(typeof p.registerMany).toBe('function')
      expect(typeof p.unregister).toBe('function')
      expect(typeof p.unregisterAll).toBe('function')
      expect(typeof p.getAll).toBe('function')
      expect(typeof p.isPressed).toBe('function')
      expect(typeof p.enable).toBe('function')
      expect(typeof p.disable).toBe('function')
    })
  })

  describe('createProvider', () => {
    it('should create a provider with default config', () => {
      const p = createProvider()
      expect(p.name).toBe('hotkeys')
    })

    it('should create a provider with custom config', () => {
      const p = createProvider({ defaultScope: 'editor', enabled: false })
      expect(p.name).toBe('hotkeys')
    })
  })

  describe('shortcut management', () => {
    it('should register a shortcut and return unregister function', () => {
      const p = createProvider()
      const unregister = p.register({
        keys: 'ctrl+s',
        handler: () => {},
        description: 'Save',
      })
      expect(p.getAll()).toHaveLength(1)
      expect(p.getAll()[0].keys).toBe('ctrl+s')

      unregister()
      expect(p.getAll()).toHaveLength(0)
    })

    it('should register many shortcuts and return unregister function', () => {
      const p = createProvider()
      const unregister = p.registerMany([
        { keys: 'ctrl+s', handler: () => {}, description: 'Save' },
        { keys: 'ctrl+z', handler: () => {}, description: 'Undo' },
        { keys: 'ctrl+y', handler: () => {}, description: 'Redo' },
      ])
      expect(p.getAll()).toHaveLength(3)

      unregister()
      expect(p.getAll()).toHaveLength(0)
    })

    it('should unregister by keys', () => {
      const p = createProvider()
      p.register({ keys: 'ctrl+s', handler: () => {} })
      p.register({ keys: 'ctrl+z', handler: () => {} })
      expect(p.getAll()).toHaveLength(2)

      p.unregister('ctrl+s')
      expect(p.getAll()).toHaveLength(1)
      expect(p.getAll()[0].keys).toBe('ctrl+z')
    })

    it('should unregister all shortcuts', () => {
      const p = createProvider()
      p.register({ keys: 'ctrl+s', handler: () => {} })
      p.register({ keys: 'ctrl+z', handler: () => {} })
      p.unregisterAll()
      expect(p.getAll()).toHaveLength(0)
    })

    it('should return registered shortcuts with metadata', () => {
      const p = createProvider()
      p.register({
        keys: 'ctrl+s',
        handler: () => {},
        description: 'Save file',
        scope: 'editor',
      })

      const all = p.getAll()
      expect(all[0].keys).toBe('ctrl+s')
      expect(all[0].description).toBe('Save file')
      expect(all[0].scope).toBe('editor')
      expect(all[0].enabled).toBe(true)
    })
  })

  // The core bug this bond fixes: it stored shortcuts in a Map but never
  // attached a key listener, so a registered handler could NEVER fire. These
  // tests dispatch REAL KeyboardEvents (jsdom) and assert the handler runs.
  describe('key event dispatch (handler firing)', () => {
    it('invokes the handler when the registered key combo is pressed', () => {
      const p = createProvider()
      const handler = vi.fn()
      p.register({ keys: 'ctrl+s', handler })

      pressKey({ key: 's', ctrlKey: true })

      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler.mock.calls[0][0]).toBeInstanceOf(KeyboardEvent)
    })

    it('does not invoke the handler for a different key combo', () => {
      const p = createProvider()
      const handler = vi.fn()
      p.register({ keys: 'ctrl+s', handler })

      pressKey({ key: 'z', ctrlKey: true })

      expect(handler).not.toHaveBeenCalled()
    })

    it('stops firing after unregister', () => {
      const p = createProvider()
      const handler = vi.fn()
      const unregister = p.register({ keys: 'ctrl+s', handler })

      pressKey({ key: 's', ctrlKey: true })
      expect(handler).toHaveBeenCalledTimes(1)

      unregister()
      pressKey({ key: 's', ctrlKey: true })
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('stops firing after unregisterAll', () => {
      const p = createProvider()
      const save = vi.fn()
      const undo = vi.fn()
      p.registerMany([
        { keys: 'ctrl+s', handler: save },
        { keys: 'ctrl+z', handler: undo },
      ])

      p.unregisterAll()
      pressKey({ key: 's', ctrlKey: true })
      pressKey({ key: 'z', ctrlKey: true })

      expect(save).not.toHaveBeenCalled()
      expect(undo).not.toHaveBeenCalled()
    })

    it('calls preventDefault by default (suppresses the browser action)', () => {
      const p = createProvider()
      p.register({ keys: 'ctrl+s', handler: () => {} })

      const event = pressKey({ key: 's', ctrlKey: true })

      expect(event.defaultPrevented).toBe(true)
    })

    it('does not call preventDefault when preventDefault is false', () => {
      const p = createProvider()
      const handler = vi.fn()
      p.register({ keys: 'ctrl+s', handler, preventDefault: false })

      const event = pressKey({ key: 's', ctrlKey: true })

      expect(handler).toHaveBeenCalledTimes(1)
      expect(event.defaultPrevented).toBe(false)
    })

    it('does not fire while an input element is focused, but fires elsewhere', () => {
      const p = createProvider()
      const handler = vi.fn()
      p.register({ keys: 'ctrl+s', handler })

      const input = document.createElement('input')
      document.body.appendChild(input)

      // Bubbles up to hotkeys-js's document listener, but its default filter
      // rejects the INPUT target.
      pressKey({ key: 's', ctrlKey: true }, input)
      expect(handler).not.toHaveBeenCalled()

      // Same combo from a non-input target fires normally.
      pressKey({ key: 's', ctrlKey: true })
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('re-registering the same combo replaces the handler (no double-fire)', () => {
      const p = createProvider()
      const first = vi.fn()
      const second = vi.fn()
      p.register({ keys: 'ctrl+s', handler: first })
      p.register({ keys: 'ctrl+s', handler: second })

      pressKey({ key: 's', ctrlKey: true })

      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)
      expect(p.getAll()).toHaveLength(1)
    })

    it('restores the previous handler when a stacked registration unregisters', () => {
      const p = createProvider()
      const parent = vi.fn()
      const modal = vi.fn()
      const disposeParent = p.register({ keys: 'Escape', handler: parent })
      const disposeModal = p.register({ keys: 'Escape', handler: modal })

      pressKey({ key: 'Escape' })
      expect(modal).toHaveBeenCalledTimes(1)
      expect(parent).not.toHaveBeenCalled()

      // Closing the modal restores the underlying parent Escape handler.
      disposeModal()
      pressKey({ key: 'Escape' })
      expect(modal).toHaveBeenCalledTimes(1)
      expect(parent).toHaveBeenCalledTimes(1)

      disposeParent()
      pressKey({ key: 'Escape' })
      expect(parent).toHaveBeenCalledTimes(1)
      expect(p.getAll()).toHaveLength(0)
    })

    it('disposing an older registration does not unbind a newer top registration', () => {
      const p = createProvider()
      const first = vi.fn()
      const second = vi.fn()
      const disposeFirst = p.register({ keys: 'ctrl+k', handler: first })
      const disposeSecond = p.register({ keys: 'ctrl+k', handler: second })

      disposeFirst()
      pressKey({ key: 'k', ctrlKey: true })
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)

      disposeSecond()
      pressKey({ key: 'k', ctrlKey: true })
      expect(second).toHaveBeenCalledTimes(1)
      expect(p.getAll()).toHaveLength(0)
    })

    it('matches layout-independent punctuation keys like ? and # by event.key', () => {
      const p = createProvider()
      const help = vi.fn()
      const del = vi.fn()
      const disposeHelp = p.register({ keys: '?', handler: help, description: 'Show help' })
      const disposeDel = p.register({ keys: '#', handler: del, description: 'Delete' })

      const helpEvent = pressKey({ key: '?', shiftKey: true })
      expect(help).toHaveBeenCalledTimes(1)
      expect(helpEvent.defaultPrevented).toBe(true)

      pressKey({ key: '#', shiftKey: true })
      expect(del).toHaveBeenCalledTimes(1)

      // Suppressed inside editable inputs/textareas, matching hotkeys-js filter.
      const input = document.createElement('input')
      document.body.appendChild(input)
      pressKey({ key: '?', shiftKey: true }, input)
      expect(help).toHaveBeenCalledTimes(1)

      // Respects disable() / enable().
      p.disable()
      pressKey({ key: '?', shiftKey: true })
      expect(help).toHaveBeenCalledTimes(1)
      p.enable()
      pressKey({ key: '?', shiftKey: true })
      expect(help).toHaveBeenCalledTimes(2)

      disposeHelp()
      disposeDel()
      pressKey({ key: '?', shiftKey: true })
      pressKey({ key: '#', shiftKey: true })
      expect(help).toHaveBeenCalledTimes(2)
      expect(del).toHaveBeenCalledTimes(1)
    })

    it('skips events whose default action was already prevented', () => {
      const p = createProvider()
      const comboHandler = vi.fn()
      const charHandler = vi.fn()
      const codeHandler = vi.fn()
      p.register({ keys: 'ctrl+s', handler: comboHandler })
      p.register({ keys: '?', handler: charHandler })
      p.register({ keys: 'a', match: 'code', handler: codeHandler })

      const child = document.createElement('div')
      document.body.appendChild(child)
      child.addEventListener('keydown', (e) => {
        e.preventDefault()
      })

      try {
        pressKey({ key: 's', ctrlKey: true }, child)
        pressKey({ key: '?', shiftKey: true }, child)
        pressKey({ key: 'q', code: 'KeyA' }, child)

        expect(comboHandler).not.toHaveBeenCalled()
        expect(charHandler).not.toHaveBeenCalled()
        expect(codeHandler).not.toHaveBeenCalled()

        // Unprevented events on document still fire normally.
        pressKey({ key: 's', ctrlKey: true })
        pressKey({ key: '?', shiftKey: true })
        pressKey({ key: 'q', code: 'KeyA' })

        expect(comboHandler).toHaveBeenCalledTimes(1)
        expect(charHandler).toHaveBeenCalledTimes(1)
        expect(codeHandler).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })
  })

  describe('match mode (key vs code)', () => {
    it('defaults single printable characters to event.key matching across layouts', () => {
      const p = createProvider()
      const onQuestion = vi.fn()
      const onLetterA = vi.fn()
      p.register({ keys: '?', handler: onQuestion })
      p.register({ keys: 'a', handler: onLetterA })

      try {
        // German layout produces '?' on physical Minus key; default 'key' matches.
        pressKey({ key: '?', code: 'Minus', shiftKey: true })
        expect(onQuestion).toHaveBeenCalledTimes(1)

        // AZERTY layout produces 'a' on physical KeyQ and 'q' on physical KeyA.
        pressKey({ key: 'q', code: 'KeyA' })
        expect(onLetterA).not.toHaveBeenCalled()

        pressKey({ key: 'a', code: 'KeyQ' })
        expect(onLetterA).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })

    it('forces physical event.code matching when match is "code"', () => {
      const p = createProvider()
      const onKeyA = vi.fn()
      const onQuestionCode = vi.fn()
      const onCtrlSCode = vi.fn()
      p.register({ keys: 'a', match: 'code', handler: onKeyA })
      p.register({ keys: '?', match: 'code', handler: onQuestionCode })
      p.register({ keys: 'ctrl+s', match: 'code', handler: onCtrlSCode })

      try {
        // Physical KeyA fires even when layout produces 'q'; physical KeyQ does not.
        pressKey({ key: 'a', code: 'KeyQ' })
        expect(onKeyA).not.toHaveBeenCalled()
        pressKey({ key: 'q', code: 'KeyA' })
        expect(onKeyA).toHaveBeenCalledTimes(1)

        // Physical Slash + Shift fires for '?' with match: 'code'; physical Minus does not.
        pressKey({ key: '?', code: 'Minus', shiftKey: true })
        expect(onQuestionCode).not.toHaveBeenCalled()
        pressKey({ key: '?', code: 'Slash', shiftKey: true })
        expect(onQuestionCode).toHaveBeenCalledTimes(1)

        // Physical KeyS + Ctrl fires on non-Latin layout; physical KeyO does not.
        pressKey({ key: 's', code: 'KeyO', ctrlKey: true })
        expect(onCtrlSCode).not.toHaveBeenCalled()
        pressKey({ key: 'ы', code: 'KeyS', ctrlKey: true })
        expect(onCtrlSCode).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })

    it('honors explicit match: "key" on multi-key combos without falling back to event.code', () => {
      const p = createProvider()
      const onCtrlSKey = vi.fn()
      p.register({ keys: 'ctrl+s', match: 'key', handler: onCtrlSKey })

      try {
        // Non-Latin event.key with physical KeyS must not fire under explicit match: 'key'.
        pressKey({ key: 'ы', code: 'KeyS', ctrlKey: true })
        expect(onCtrlSKey).not.toHaveBeenCalled()

        pressKey({ key: 's', code: 'KeyO', ctrlKey: true })
        expect(onCtrlSKey).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })
  })

  describe('provider dispatch filters', () => {
    it('skips handler and preventDefault when config.filter returns false', () => {
      const filter = vi.fn((_event: KeyboardEvent, shortcut: { keys: string }) => {
        return shortcut.keys !== 'ctrl+k'
      })
      const p = createProvider({ filter })
      const onK = vi.fn()
      const onS = vi.fn()
      const onQ = vi.fn()
      p.register({ keys: 'ctrl+k', handler: onK })
      p.register({ keys: 'ctrl+s', handler: onS })
      p.register({ keys: '?', handler: onQ })

      try {
        const blockedEvent = pressKey({ key: 'k', ctrlKey: true })
        expect(onK).not.toHaveBeenCalled()
        expect(blockedEvent.defaultPrevented).toBe(false)
        expect(filter).toHaveBeenCalledWith(
          blockedEvent,
          expect.objectContaining({ keys: 'ctrl+k' }),
        )

        const allowedEvent = pressKey({ key: 's', ctrlKey: true })
        expect(onS).toHaveBeenCalledTimes(1)
        expect(allowedEvent.defaultPrevented).toBe(true)

        pressKey({ key: '?', shiftKey: true })
        expect(onQ).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })

    it('yields Escape to open overlays when yieldEscapeToOverlays is true', () => {
      const p = createProvider({ yieldEscapeToOverlays: true })
      const onEscape = vi.fn()
      const onSave = vi.fn()
      p.register({ keys: 'Escape', handler: onEscape })
      p.register({ keys: 'ctrl+s', handler: onSave })

      try {
        // No overlay open -> Escape fires.
        pressKey({ key: 'Escape' })
        expect(onEscape).toHaveBeenCalledTimes(1)

        // Open dialog, menu, and listbox each suppress Escape without preventing default.
        for (const role of ['dialog', 'menu', 'listbox']) {
          const overlay = document.createElement('div')
          overlay.setAttribute('role', role)
          document.body.appendChild(overlay)

          const escEvent = pressKey({ key: 'Escape' })
          expect(onEscape).toHaveBeenCalledTimes(1)
          expect(escEvent.defaultPrevented).toBe(false)

          // Non-Escape shortcuts are unaffected.
          pressKey({ key: 's', ctrlKey: true })
          overlay.remove()
        }
        expect(onSave).toHaveBeenCalledTimes(3)

        // Hidden or aria-hidden overlays do not suppress Escape.
        const hiddenDialog = document.createElement('div')
        hiddenDialog.setAttribute('role', 'dialog')
        hiddenDialog.setAttribute('hidden', '')
        document.body.appendChild(hiddenDialog)

        pressKey({ key: 'Escape' })
        expect(onEscape).toHaveBeenCalledTimes(2)
        hiddenDialog.remove()

        // Once all overlays are gone, Escape fires again.
        pressKey({ key: 'Escape' })
        expect(onEscape).toHaveBeenCalledTimes(3)
      } finally {
        p.unregisterAll()
      }
    })

    it('does not suppress Escape when yieldEscapeToOverlays is omitted/false', () => {
      const p = createProvider()
      const onEscape = vi.fn()
      p.register({ keys: 'Escape', handler: onEscape })

      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      document.body.appendChild(dialog)

      try {
        pressKey({ key: 'Escape' })
        expect(onEscape).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })

    it('ignores Enter and Space shortcuts on activation controls when ignoreActivationOnControls is true', () => {
      const p = createProvider({ ignoreActivationOnControls: true })
      const onEnter = vi.fn()
      const onSpaceChar = vi.fn()
      const onSpaceAlias = vi.fn()
      p.register({ keys: 'Enter', handler: onEnter })
      p.register({ keys: ' ', handler: onSpaceChar })
      p.register({ keys: 'space', handler: onSpaceAlias })

      const button = document.createElement('button')
      const buttonLabel = document.createElement('span')
      button.appendChild(buttonLabel)

      const link = document.createElement('a')
      link.href = '#top'

      const summary = document.createElement('summary')

      const roleButton = document.createElement('div')
      roleButton.setAttribute('role', 'button')
      const roleButtonChild = document.createElement('span')
      roleButton.appendChild(roleButtonChild)

      const plainDiv = document.createElement('div')

      document.body.append(button, link, summary, roleButton, plainDiv)

      try {
        for (const controlTarget of [
          button,
          buttonLabel,
          link,
          summary,
          roleButton,
          roleButtonChild,
        ]) {
          const enterEvent = pressKey({ key: 'Enter' }, controlTarget)
          const spaceEvent = pressKey({ key: ' ' }, controlTarget)
          expect(enterEvent.defaultPrevented).toBe(false)
          expect(spaceEvent.defaultPrevented).toBe(false)
        }
        expect(onEnter).not.toHaveBeenCalled()
        expect(onSpaceChar).not.toHaveBeenCalled()
        expect(onSpaceAlias).not.toHaveBeenCalled()

        // Non-control elements still invoke Enter and Space shortcuts normally.
        pressKey({ key: 'Enter' }, plainDiv)
        expect(onEnter).toHaveBeenCalledTimes(1)

        // Dispatch Space without preventDefault on plainDiv; note ' ' handler runs first
        // and calls preventDefault, so test space alias separately afterwards.
        pressKey({ key: ' ' }, plainDiv)
        expect(onSpaceChar).toHaveBeenCalledTimes(1)

        p.unregister(' ')
        pressKey({ key: ' ' }, plainDiv)
        expect(onSpaceAlias).toHaveBeenCalledTimes(1)
      } finally {
        p.unregisterAll()
      }
    })
  })

  describe('enable/disable', () => {
    it('should disable all shortcuts', () => {
      const p = createProvider()
      p.register({ keys: 'ctrl+s', handler: () => {} })
      p.disable()
      expect(p.getAll()[0].enabled).toBe(false)
    })

    it('should re-enable all shortcuts', () => {
      const p = createProvider()
      p.register({ keys: 'ctrl+s', handler: () => {} })
      p.disable()
      p.enable()
      expect(p.getAll()[0].enabled).toBe(true)
    })

    it('disable() suppresses firing; enable() restores it', () => {
      const p = createProvider()
      const handler = vi.fn()
      p.register({ keys: 'ctrl+s', handler })

      p.disable()
      pressKey({ key: 's', ctrlKey: true })
      expect(handler).not.toHaveBeenCalled()

      p.enable()
      pressKey({ key: 's', ctrlKey: true })
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('starts disabled when configured with enabled: false', () => {
      const p = createProvider({ enabled: false })
      const handler = vi.fn()
      p.register({ keys: 'ctrl+s', handler })

      pressKey({ key: 's', ctrlKey: true })
      expect(handler).not.toHaveBeenCalled()
      expect(p.getAll()[0].enabled).toBe(false)
    })
  })

  describe('isPressed', () => {
    it('should return false for unpressed keys', () => {
      const p = createProvider()
      expect(p.isPressed('shift')).toBe(false)
    })

    it('reflects a key that is currently held down', () => {
      const p = createProvider()
      // Attach a binding so hotkeys-js installs its document listener.
      p.register({ keys: 'ctrl+s', handler: () => {} })

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      expect(p.isPressed('a')).toBe(true)

      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }))
      expect(p.isPressed('a')).toBe(false)
    })
  })
})

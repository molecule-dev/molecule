/**
 * Simple rich text editor implementation for molecule.dev.
 *
 * @module
 */

import createDOMPurify from 'dompurify'

import type {
  EditorEvent,
  EditorEventHandler,
  EditorOptions,
  FormatType,
  RichTextEditor,
  RichTextProvider,
  RichTextValue,
  TextChangeData,
} from './types.js'
import { defaultToolbars } from './utilities.js'

/**
 * Sanitize untrusted HTML before assigning it to an element's `innerHTML`. This is the
 * SILENT DEFAULT rich-text provider (auto-bonded when no provider is wired), so its
 * content-load path must be safe-by-default — otherwise a generated forum/comments/notes
 * app rendering another user's stored HTML would execute `<img onerror>`/`<svg onload>`
 * payloads (stored XSS). DOMPurify strips scripts, event-handler attributes, and
 * `javascript:`/`data:` URLs via an allowlist while preserving rich-text formatting.
 * [P5FE-10 secure-by-default]
 *
 * [X1-2] DOMPurify only sanitizes when bound to a live `window`/DOM; bound to none it returns
 * its input UNCHANGED — a SILENT no-op that would let stored XSS pass straight through. Since
 * DOMPurify 3.3+ no longer reliably binds to the global window at module-eval time under some
 * module-graph / test-env load orderings, bind LAZILY to the live window on first use (and
 * re-bind if an unbound instance is ever observed). At call time `window` always exists in the
 * browser where this frontend code runs (and in the jsdom/happy-dom test env), so this is
 * correct everywhere — and it fails LOUD via tests if the sanitizer ever regresses to a no-op.
 */
let purifier: ReturnType<typeof createDOMPurify> | null = null
const getPurifier = (): ReturnType<typeof createDOMPurify> | null => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  if (!purifier || !purifier.isSupported) {
    purifier = createDOMPurify(window)
  }
  return purifier.isSupported ? purifier : null
}

const sanitizeHtml = (html: string): string => {
  const activePurifier = getPurifier()
  return activePurifier ? activePurifier.sanitize(html) : ''
}

/**
 * HTML-escapes plain text before it is wrapped in the paragraph markup that
 * `textToValue` produces. The resulting `.html` is a value apps persist and
 * later render — raw markup in the source text (e.g. `<img onerror=…>`)
 * would otherwise survive into the stored `.html` verbatim and become a
 * stored-XSS payload wherever it is innerHTML-ed. The plain `text` field is
 * returned UNCHANGED: it is rendered as text by consumers, and escaping it
 * would corrupt it.
 */
const escapeHtmlText = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

/**
 * Create a simple contentEditable-based rich text provider. This is a basic
 * fallback — for production use, prefer a dedicated provider like
 * `@molecule/app-rich-text-quill`.
 * @returns A RichTextProvider using the browser's contentEditable API.
 */
export const createSimpleRichTextProvider = (): RichTextProvider => {
  return {
    getName: () => 'simple',

    getToolbarPresets: () => defaultToolbars,

    createEmptyValue: () => ({
      text: '',
      html: '',
    }),

    htmlToValue: (html: string) => {
      const activePurifier = getPurifier()
      if (!activePurifier) {
        return { text: '', html: '' }
      }
      const clean = activePurifier.sanitize(html)
      const div = document.createElement('div')
      div.innerHTML = clean
      return {
        text: div.textContent || '',
        html: clean,
      }
    },

    textToValue: (text: string) => ({
      text,
      html: `<p>${escapeHtmlText(text).replace(/\n/g, '</p><p>')}</p>`,
    }),

    createEditor: (options: EditorOptions): RichTextEditor => {
      const { container, value, placeholder, readOnly } = options

      // Create content-editable div
      const editorEl = document.createElement('div')
      editorEl.contentEditable = readOnly ? 'false' : 'true'
      editorEl.innerHTML = sanitizeHtml(value?.html || '')
      editorEl.setAttribute('data-placeholder', placeholder || '')
      editorEl.style.minHeight = '100px'
      editorEl.style.padding = '8px'
      editorEl.style.border = '1px solid #ccc'
      editorEl.style.borderRadius = '4px'
      editorEl.style.outline = 'none'
      container.appendChild(editorEl)

      const eventHandlers = new Map<string, Set<EditorEventHandler>>()
      let enabled = !readOnly

      const emit = <T>(event: EditorEvent, data: T): void => {
        eventHandlers.get(event)?.forEach((handler) => handler(data))
      }

      const getValue = (): RichTextValue => ({
        text: editorEl.textContent || '',
        html: editorEl.innerHTML,
      })

      let previousValue = getValue()

      editorEl.addEventListener('input', () => {
        const newValue = getValue()
        emit<TextChangeData>('text-change', {
          value: newValue,
          previousValue,
          source: 'user',
        })
        previousValue = newValue
      })

      editorEl.addEventListener('focus', () => emit('focus', undefined))
      editorEl.addEventListener('blur', () => emit('blur', undefined))

      return {
        getValue,

        setValue: (newValue: RichTextValue) => {
          const prev = getValue()
          editorEl.innerHTML = sanitizeHtml(newValue.html)
          // Re-read from the sanitized DOM so getValue()/events round-trip clean HTML.
          previousValue = getValue()
          emit<TextChangeData>('text-change', {
            value: previousValue,
            previousValue: prev,
            source: 'api',
          })
        },

        getText: () => editorEl.textContent || '',
        getHTML: () => editorEl.innerHTML,
        getLength: () => (editorEl.textContent || '').length,

        insertText: (text: string) => {
          document.execCommand('insertText', false, text)
        },

        insertHTML: (html: string) => {
          document.execCommand('insertHTML', false, sanitizeHtml(html))
        },

        insertEmbed: (type: string, embedValue: unknown) => {
          if (type === 'image' && typeof embedValue === 'string') {
            document.execCommand('insertImage', false, embedValue)
          }
        },

        deleteText: () => {
          document.execCommand('delete')
        },

        format: (format: FormatType) => {
          const commandMap: Record<string, string> = {
            bold: 'bold',
            italic: 'italic',
            underline: 'underline',
            strike: 'strikeThrough',
          }
          const command = commandMap[format]
          if (command) {
            document.execCommand(command)
          }
        },

        formatText: () => {
          // Not fully supported in simple implementation
        },

        removeFormat: () => {
          document.execCommand('removeFormat')
        },

        getSelection: () => {
          const selection = window.getSelection()
          if (!selection || selection.rangeCount === 0) return null

          const range = selection.getRangeAt(0)
          if (!container.contains(range.commonAncestorContainer)) return null

          return {
            index: range.startOffset,
            length: range.toString().length,
          }
        },

        setSelection: (index: number, length = 0) => {
          const range = document.createRange()
          const selection = window.getSelection()
          if (!selection) return

          const textNode = editorEl.firstChild
          if (textNode && textNode.nodeType === Node.TEXT_NODE) {
            range.setStart(textNode, Math.min(index, textNode.textContent?.length || 0))
            range.setEnd(textNode, Math.min(index + length, textNode.textContent?.length || 0))
            selection.removeAllRanges()
            selection.addRange(range)
          }
        },

        focus: () => editorEl.focus(),
        blur: () => editorEl.blur(),
        hasFocus: () => document.activeElement === editorEl,

        enable: () => {
          enabled = true
          editorEl.contentEditable = 'true'
        },

        disable: () => {
          enabled = false
          editorEl.contentEditable = 'false'
        },

        isEnabled: () => enabled,

        on: <T>(event: EditorEvent, handler: EditorEventHandler<T>) => {
          if (!eventHandlers.has(event)) {
            eventHandlers.set(event, new Set())
          }
          eventHandlers.get(event)!.add(handler as EditorEventHandler)
          return () => eventHandlers.get(event)?.delete(handler as EditorEventHandler)
        },

        off: <T>(event: EditorEvent, handler: EditorEventHandler<T>) => {
          eventHandlers.get(event)?.delete(handler as EditorEventHandler)
        },

        getEditorInstance: () => editorEl,

        destroy: () => {
          eventHandlers.clear()
          editorEl.remove()
        },
      }
    },
  }
}

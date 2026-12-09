// @vitest-environment jsdom

/**
 * A `read_file` card names the file(s) it read — one `path` or a batch `paths` — and
 * each name opens its own file.
 *
 * @module
 */

import { cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import type { ToolCallCardProps } from '@molecule/app-ide-panel-logic'
import { I18nProvider, ThemeProvider } from '@molecule/app-react'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ToolCallCard } from '../components/ToolCallCard.js'
import { buildThemeProvider } from './theme-test-provider.js'

/**
 * Wrap a card in the contexts it mounts in.
 *
 * @param children - The card.
 * @returns The wrapped tree.
 */
function wrap(children: ReactNode): ReactElement {
  return (
    <I18nProvider provider={createSimpleI18nProvider('en')}>
      <ThemeProvider provider={buildThemeProvider()}>{children}</ThemeProvider>
    </I18nProvider>
  )
}

function renderRead(overrides: Partial<ToolCallCardProps> = {}): HTMLElement {
  const { container } = render(
    wrap(
      <ToolCallCard
        id="tc-1"
        name="read_file"
        input={{ paths: ['my-app/app/src/App.tsx', 'my-app/app/src/pages/Home.tsx'] }}
        status="done"
        output={{
          files: [
            { path: '/workspace/my-app/app/src/App.tsx', content: 'export const App = 1' },
            { path: '/workspace/my-app/app/src/pages/Home.tsx', error: 'No such file' },
          ],
        }}
        {...overrides}
      />,
    ),
  )
  return container
}

beforeEach(() => {
  setClassMap(classMap)
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('ToolCallCard — read_file', () => {
  it('names every file of a batch read and opens the one clicked', () => {
    const opened: string[] = []
    const container = renderRead({ onFileOpen: (p) => opened.push(p) })
    expect(container.textContent).toContain('Read')
    expect(container.textContent).toContain('App.tsx')
    expect(container.textContent).toContain('Home.tsx')
    const codes = Array.from(container.querySelectorAll('code'))
    const home = codes
      .find((c) => c.textContent === 'Home.tsx')!
      .querySelector('button') as HTMLElement
    fireEvent.click(home)
    expect(opened).toContain('my-app/app/src/pages/Home.tsx')
  })

  it('still names a single-path read', () => {
    const container = renderRead({
      input: { path: 'my-app/AGENTS.md' },
      output: { path: '/workspace/my-app/AGENTS.md', content: '# Agents' },
    })
    expect(container.textContent).toContain('AGENTS.md')
  })

  it('opens the file a name belongs to even when an earlier path named nothing', () => {
    // `src/` has no basename, so it gets no `code` segment in the label — but it
    // is still the FIRST entry of the raw path list. Indexing that raw list by
    // the label's segment position made `App.tsx` open `src/` instead of the
    // file it names.
    const opened: string[] = []
    const container = renderRead({
      input: { paths: ['src/', 'my-app/app/src/App.tsx'] },
      onFileOpen: (p) => opened.push(p),
    })
    expect(container.textContent).toContain('App.tsx')
    const code = Array.from(container.querySelectorAll('code')).find(
      (c) => c.textContent === 'App.tsx',
    ) as HTMLElement
    fireEvent.click(code.querySelector('button') as HTMLElement)
    expect(opened).toEqual(['my-app/app/src/App.tsx'])
  })

  it('puts the open action on a native button inside the code element', () => {
    const opened: string[] = []
    const doubleClicked: string[] = []
    const container = renderRead({
      onFileOpen: (p) => opened.push(p),
      onFileDoubleClick: (p) => doubleClicked.push(p),
    })
    const button = Array.from(container.querySelectorAll('code button')).find(
      (el) => el.textContent === 'App.tsx',
    ) as HTMLButtonElement

    // `code` is a semantic element and cannot be a button, so a real <button>
    // carries the action. A native button is Enter/Space activated by the
    // browser itself, which jsdom does not implement — it dispatches the click
    // the browser would, through the same element.
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('type')).toBe('button')
    expect(button.getAttribute('aria-label')).toBe('Open my-app/app/src/App.tsx')

    fireEvent.click(button)
    expect(opened).toEqual(['my-app/app/src/App.tsx'])

    fireEvent.doubleClick(button)
    expect(doubleClicked).toEqual(['my-app/app/src/App.tsx'])
    // Neither gesture bubbles to the row's own handler.
    expect(opened).toEqual(['my-app/app/src/App.tsx'])
  })

  it('keeps filenames inline at 13px inside the label row and free of nested controls', () => {
    const container = renderRead({ onFileOpen: () => {} })

    // No interactive element may nest another interactive element (axe `nested-interactive`).
    for (const control of container.querySelectorAll('button, [role="button"]')) {
      expect(control.querySelector('button, [role="button"], [tabindex]')).toBeNull()
    }

    // Both filenames stay inline in the 13px label span with the comma intact.
    const openButtons = Array.from(container.querySelectorAll('code button')) as HTMLElement[]
    expect(openButtons.map((el) => el.textContent)).toEqual(['App.tsx', 'Home.tsx'])
    const labelSpan = openButtons[0].closest(
      'span[style*="text-overflow: ellipsis"]',
    ) as HTMLElement
    expect(labelSpan).not.toBeNull()
    expect(labelSpan.textContent).toBe('Read App.tsx, Home.tsx')
    expect((labelSpan.parentElement as HTMLElement).style.fontSize).toBe('13px')
  })

  it('keeps an edit_file filename inline at 13px before diff stats and chevron', () => {
    const onFileOpen = [] as string[]
    const onFileDiff = [] as string[]
    const { container } = render(
      wrap(
        <ToolCallCard
          id="tc-edit-inline"
          name="edit_file"
          input={{
            path: 'src/App.tsx',
            replacements: [{ old_string: 'a', new_string: 'b\nc' }],
          }}
          output={{ replacementsApplied: 1 }}
          status="done"
          fileDiff={{ original: 'a\n', modified: 'b\nc\n' }}
          onFileOpen={(p) => onFileOpen.push(p)}
          onFileDiff={(p) => onFileDiff.push(p)}
          onFileRevert={async () => {}}
        />,
      ),
    )

    for (const control of container.querySelectorAll('button, [role="button"]')) {
      expect(control.querySelector('button, [role="button"], [tabindex]')).toBeNull()
    }

    const fileBtn = container.querySelector('code button') as HTMLElement
    expect(fileBtn).not.toBeNull()
    expect(fileBtn.textContent).toBe('App.tsx')
    const labelSpan = fileBtn.closest('span[style*="text-overflow: ellipsis"]') as HTMLElement
    expect(labelSpan).not.toBeNull()
    expect(labelSpan.textContent).toBe('Edit App.tsx')
    expect((labelSpan.parentElement as HTMLElement).style.fontSize).toBe('13px')

    // Filename sits BEFORE diff stats and the disclosure chevron in document order.
    const row = container.querySelector('[data-mol-id="tool-call-row"]') as HTMLElement
    const toggle = container.querySelector('[data-mol-id="tool-call-toggle"]') as HTMLElement
    expect(fileBtn.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    // Clicking the filename opens the file without triggering onFileDiff; clicking the row opens diff.
    fireEvent.click(fileBtn)
    expect(onFileOpen).toEqual(['src/App.tsx'])
    expect(onFileDiff).toEqual([])
    fireEvent.click(row)
    expect(onFileDiff).toEqual(['src/App.tsx'])
  })
})

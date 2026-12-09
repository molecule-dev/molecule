// @vitest-environment jsdom

/**
 * A `read_file` card names the file(s) it read — one `path` or a batch `paths`
 * — and each name opens its own file.
 *
 * A port of `@molecule/app-ide-react`'s `ToolCallCard.read-file.test.tsx` with
 * the same test names and the same assertions, mounted as a real Solid root
 * under the theme provider (the only provider the card needs).
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import type { ToolCallCardProps } from '@molecule/app-ide-panel-logic'
import { MoleculeProvider } from '@molecule/app-solid'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ToolCallCard } from '../components/ToolCallCard.jsx'
import { buildThemeProvider } from './theme-test-provider.js'

/** The root this file last mounted, disposed before the next render. */
const mounted: { dispose?: () => void; container?: HTMLElement } = {}

/**
 * Render a `read_file` card inside the contexts it mounts in.
 *
 * @param overrides - Props to override.
 * @returns The container.
 */
function renderRead(overrides: Partial<ToolCallCardProps> = {}): HTMLElement {
  mounted.dispose?.()
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  mounted.container = container
  mounted.dispose = render(
    () => (
      <MoleculeProvider theme={buildThemeProvider()}>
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
        />
      </MoleculeProvider>
    ),
    container,
  )
  return container
}

beforeEach(() => {
  setClassMap(classMap)
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  mounted.dispose?.()
  mounted.dispose = undefined
  document.body.innerHTML = ''
  setProvider(createSimpleI18nProvider())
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
    home.click()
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
    ;(code.querySelector('button') as HTMLElement).click()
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

    button.click()
    expect(opened).toEqual(['my-app/app/src/App.tsx'])

    button.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    expect(doubleClicked).toEqual(['my-app/app/src/App.tsx'])
    // Neither gesture bubbles to the row's own handler.
    expect(opened).toEqual(['my-app/app/src/App.tsx'])
  })

  it('keeps filenames inline at 13px inside the label row and free of nested controls', () => {
    // axe `nested-interactive`: the row itself is presentation-only, while the
    // inline filename buttons and chevron button are independent controls.
    const container = renderRead({ onFileOpen: () => {} })

    const row = container.querySelector('[data-mol-id="tool-call-row"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.getAttribute('role')).toBe('presentation')
    expect(
      container.querySelector(
        'button button, button [role="button"], [role="button"] button, [role="button"] [role="button"]',
      ),
    ).toBeNull()

    const open = Array.from(container.querySelectorAll('code button')).find(
      (el) => el.textContent === 'App.tsx',
    ) as HTMLElement
    expect(open).not.toBeUndefined()
    expect(row.contains(open)).toBe(true)
    const labelSpan = open.closest('span')?.parentElement as HTMLElement | null
    expect(labelSpan?.style.fontSize).toBe('13px')
    expect(row.textContent).toContain('Read App.tsx, Home.tsx')
  })

  it('keeps an edit_file filename inline at 13px before diff stats and chevron', () => {
    const opened: string[] = []
    const diffed: string[] = []
    const container = renderRead({
      name: 'edit_file',
      input: {
        path: 'src/App.tsx',
        replacements: [{ old_string: 'a', new_string: 'b\nc' }],
      },
      output: { replacementsApplied: 1 },
      onFileOpen: (p) => opened.push(p),
      onFileDiff: (p) => diffed.push(p),
    })

    const row = container.querySelector('[data-mol-id="tool-call-row"]') as HTMLElement
    const fileBtn = container.querySelector('code button') as HTMLButtonElement
    const toggleBtn = container.querySelector(
      '[data-mol-id="tool-call-toggle"]',
    ) as HTMLButtonElement
    expect(row).not.toBeNull()
    expect(fileBtn.textContent).toBe('App.tsx')
    expect(row.contains(fileBtn)).toBe(true)
    expect(toggleBtn).not.toBeNull()
    expect(
      fileBtn.compareDocumentPosition(toggleBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect((fileBtn.closest('span')?.parentElement as HTMLElement | null)?.style.fontSize).toBe(
      '13px',
    )
    expect(fileBtn.closest('code')?.style.flexShrink).toBe('')

    fileBtn.click()
    expect(opened).toEqual(['src/App.tsx'])
    expect(diffed).toEqual([])

    toggleBtn.click()
    expect(diffed).toEqual(['src/App.tsx'])
  })
})

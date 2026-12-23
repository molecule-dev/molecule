// @vitest-environment jsdom

/**
 * Everything about the work in flight shares ONE card: the plan, background tasks
 * and (given by the host) tests and files are sections of the same frame.
 *
 * @module
 */

import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import type { TestItem } from '@molecule/app-ide-panel-logic'
import { EMPTY_RUN_STATE, type TestsRunState } from '@molecule/app-ide-panel-logic'
import { I18nProvider, ThemeProvider } from '@molecule/app-react'
import { lightTheme, type ThemeProvider as ThemeProviderType } from '@molecule/app-theme'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { BackgroundTasksStrip } from '../components/BackgroundTasksStrip.js'
import { DockStrip } from '../components/DockStrip.js'
import { latestPlan, PlanCard } from '../components/PlanCard.js'
import { TestStatusBar } from '../components/TestStatusBar.js'
import { WorkCard } from '../components/WorkCard.js'

function buildThemeProvider(): ThemeProviderType {
  return {
    getTheme: () => lightTheme,
    getThemes: () => [lightTheme],
    setTheme: () => {},
    toggleMode: () => {},
    subscribe: () => () => {},
  }
}

const plan = latestPlan([
  {
    toolCalls: [
      {
        name: 'update_task_list',
        input: { todos: [{ content: 'Fix it', status: 'in_progress' }] },
      },
    ],
  },
])

beforeEach(() => {
  setClassMap(classMap)
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('WorkCard', () => {
  it('keeps an action click from also toggling the file disclosure', () => {
    const onToggle = vi.fn()
    const { getByText, container } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <ThemeProvider provider={buildThemeProvider()}>
          <DockStrip
            molId="files"
            toggleMolId="files-toggle"
            expanded={false}
            onToggle={onToggle}
            label="Files"
            hideLabel
            actions={<button type="button">Commit 2 files</button>}
          />
        </ThemeProvider>
      </I18nProvider>,
    )
    // The action is the overlay button's sibling, so its click never toggles.
    fireEvent.click(getByText('Commit 2 files'))
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(container.querySelector('[data-mol-id="files-toggle"]')!)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('gives info disclosures a clickable hover recipe (tray=%s)', (tray) => {
    const section = (
      <DockStrip
        molId="info"
        toggleMolId="info-toggle"
        expanded={false}
        onToggle={() => {}}
        label="Info"
      />
    )
    const { container } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <ThemeProvider provider={buildThemeProvider()}>
          {tray ? <WorkCard>{section}</WorkCard> : section}
        </ThemeProvider>
      </I18nProvider>,
    )
    const control = container.querySelector<HTMLElement>('[data-mol-id="info-toggle"]')!
    // The standalone row's visual chrome is the overlay button's parent; the
    // tray chip itself is the control.
    const chrome = control.tagName === 'BUTTON' ? control.parentElement! : control
    const recipe = classMap.button({ variant: 'ghost', color: 'secondary', size: 'xs' })
    for (const token of recipe.split(/\s+/).filter(Boolean)) {
      expect(chrome.classList.contains(token)).toBe(true)
    }
    // Inline backgrounds would override the design system's hover background.
    expect(chrome.style.background).toBe('')
    expect(chrome.style.backgroundColor).toBe('')
  })

  it('holds the plan and the background tasks in one frame', () => {
    const { container } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <ThemeProvider provider={buildThemeProvider()}>
          <WorkCard>
            <PlanCard todos={plan} />
            <BackgroundTasksStrip
              tasks={[
                {
                  id: 'mol-bg-1',
                  command: 'npm test',
                  description: 'Run the tests',
                  status: 'running',
                  startedAt: Date.now(),
                },
              ]}
            />
          </WorkCard>
        </ThemeProvider>
      </I18nProvider>,
    )
    const frames = container.querySelectorAll('[data-mol-id="work-card"]')
    expect(frames).toHaveLength(1)
    expect(frames[0].querySelector('[data-mol-id="task-list-card"]')).not.toBeNull()
    expect(frames[0].querySelector('[data-mol-id="chat-background-tasks"]')).not.toBeNull()
  })

  it.each(['idle', 'running', 'finished'] as const)(
    'opens the tests view directly from the %s summary',
    (state) => {
      const run: TestsRunState = {
        ...EMPTY_RUN_STATE,
        runId: 'r1',
        running: state === 'running',
        queued: ['a', 'b'],
        currentId: null,
        output: [],
        results:
          state === 'finished'
            ? {
                a: {
                  status: 'passed',
                  durationMs: 1,
                  passed: 3,
                  failed: 0,
                  skipped: 0,
                  output: '',
                },
                b: {
                  status: 'failed',
                  durationMs: 1,
                  passed: 0,
                  failed: 1,
                  skipped: 0,
                  output: '',
                },
              }
            : {},
        cases: {},
        skipPending: false,
        skipUnavailable: false,
        outcome: state === 'finished' ? 'completed' : null,
        error: null,
        startedAt: 0,
        durationMs: 5,
      }
      const tests: TestItem[] = [
        { id: 'a', file: 'a.test.ts', kind: 'unit', workspace: '.' },
        { id: 'b', file: 'e2e/b.spec.ts', kind: 'e2e', workspace: '.' },
      ]
      const onOpen = vi.fn()
      const onStop = vi.fn()
      const { container } = render(
        <I18nProvider provider={createSimpleI18nProvider('en')}>
          <ThemeProvider provider={buildThemeProvider()}>
            <WorkCard>
              <TestStatusBar run={run} tests={tests} onOpen={onOpen} onStop={onStop} />
            </WorkCard>
          </ThemeProvider>
        </I18nProvider>,
      )
      const summary = container.querySelector('[data-mol-id="tests-bar-toggle"]')!
      expect(summary.hasAttribute('aria-expanded')).toBe(false)
      expect(container.querySelector('[data-mol-id="tests-bar-counts"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="tests-bar-open"]')).toBeNull()
      fireEvent.click(summary)
      expect(onOpen).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-mol-id="tests-bar-open"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="tests-bar-detail"]')).toBeNull()
      fireEvent.keyDown(summary, { key: 'Enter' })
      expect(onOpen).toHaveBeenCalledTimes(2)
      if (state === 'running') {
        const stopBtn = container.querySelector('[data-mol-id="tests-bar-stop"]')!
        expect(stopBtn.querySelector('span')?.classList.contains(classMap.textSize('sm'))).toBe(
          true,
        )
        fireEvent.click(stopBtn)
        expect(onStop).toHaveBeenCalledTimes(1)
        expect(onOpen).toHaveBeenCalledTimes(2)
      }
    },
  )

  it('uses symmetric 6px padding, 3px top radius, and uniform sm font size on work tray chips', () => {
    const { container } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <ThemeProvider provider={buildThemeProvider()}>
          <WorkCard>
            <PlanCard todos={[{ content: 'Step 1', status: 'in_progress' }]} />
          </WorkCard>
        </ThemeProvider>
      </I18nProvider>,
    )
    const card = container.querySelector<HTMLElement>('[data-mol-id="work-card"]')!
    expect(card.style.borderRadius).toMatch(/^3px 3px 0(px)? 0(px)?$/)
    expect(card.style.marginBottom).toBe('-3px')
    expect(card.style.paddingBottom).toBe('3px')
    const chipRow = card.firstElementChild as HTMLElement
    expect(chipRow.style.padding).toBe('6px')
    const chipLabel = Array.from(
      container.querySelectorAll('[data-mol-id="task-list-toggle"] span'),
    ).find((el) => el.textContent?.includes('Plan'))!
    expect(chipLabel.classList.contains(classMap.textSize('sm'))).toBe(true)
  })

  it('keeps chips and action on one row when they fit, and stacks into two balanced rows when narrow', () => {
    const protoClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const protoRect = HTMLElement.prototype.getBoundingClientRect
    let width = 480
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute('data-mol-id') === 'work-card' ? width : 120
      },
    })
    HTMLElement.prototype.getBoundingClientRect = function () {
      const id = (this as HTMLElement).getAttribute('data-mol-id')
      const w = id === 'work-card-action' ? 150 : 120
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: w,
        bottom: 26,
        width: w,
        height: 26,
        toJSON: () => ({}),
      }
    }

    try {
      const tree = (
        <I18nProvider provider={createSimpleI18nProvider('en')}>
          <ThemeProvider provider={buildThemeProvider()}>
            <WorkCard
              actionSummary={<span>2 uncommitted files</span>}
              action={
                <div data-mol-id="work-card-action">
                  <button type="button">Commit 2 files</button>
                </div>
              }
            >
              <button type="button">Chip A</button>
              <button type="button">Chip B</button>
            </WorkCard>
          </ThemeProvider>
        </I18nProvider>
      )
      const { container, rerender } = render(tree)
      // Wide (480px): 246px chips + 150px action fits on one row.
      expect(
        container.querySelector('[data-mol-id="work-card"]')?.getAttribute('data-stacked'),
      ).toBeNull()
      expect(container.querySelector('[data-mol-id="work-card-action-row"]')).toBeNull()

      // Narrow (320px): chips + action overflow one row -> stacks cleanly with summary opposite Commit.
      width = 320
      rerender(
        <I18nProvider provider={createSimpleI18nProvider('en')}>
          <ThemeProvider provider={buildThemeProvider()}>
            <WorkCard
              actionSummary={<span>2 uncommitted files</span>}
              action={
                <div data-mol-id="work-card-action">
                  <button type="button">Commit 2 files</button>
                </div>
              }
            >
              <button type="button">Chip A</button>
              <button type="button">Chip B</button>
              <button type="button">Chip C</button>
            </WorkCard>
          </ThemeProvider>
        </I18nProvider>,
      )
      expect(
        container.querySelector('[data-mol-id="work-card"]')?.getAttribute('data-stacked'),
      ).toBe('true')
      const actionRow = container.querySelector('[data-mol-id="work-card-action-row"]')
      expect(actionRow).not.toBeNull()
      expect(actionRow?.textContent).toContain('2 uncommitted files')
      expect(actionRow?.textContent).toContain('Commit 2 files')
    } finally {
      if (protoClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', protoClientWidth)
      }
      HTMLElement.prototype.getBoundingClientRect = protoRect
    }
  })
})

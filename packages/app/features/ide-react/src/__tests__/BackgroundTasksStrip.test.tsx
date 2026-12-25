// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import type * as AppReact from '@molecule/app-react'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { BackgroundTasksStrip } from '../components/BackgroundTasksStrip.js'

// Keep the real module (the component now reads `t` from `useTranslation`, which
// must reach the bonded provider) and pin only the theme mode this test assumes.
vi.mock('@molecule/app-react', async () => ({
  ...(await vi.importActual<typeof AppReact>('@molecule/app-react')),
  useThemeMode: () => 'light',
}))
beforeEach(() => {
  setClassMap(classMap)
  setProvider(createSimpleI18nProvider('en'))
})
afterEach(cleanup)

describe('background progress', () => {
  it('shows measured output in collapsed and expanded states without inventing a percentage', () => {
    const { container, rerender } = render(
      <BackgroundTasksStrip
        tasks={[
          {
            id: 'summary',
            kind: 'agent',
            command: 'Summarize context',
            status: 'running',
            startedAt: Date.now(),
            outputChars: 1024,
          },
        ]}
      />,
    )
    expect(container.textContent).toContain('1,024 characters produced')
    // Exclude embedded SVG <style> rules (e.g. keyframe percentages) from visible text.
    const visible = container.cloneNode(true) as HTMLElement
    for (const styleEl of visible.querySelectorAll('style')) styleEl.remove()
    expect(visible.textContent ?? '').not.toContain('%')
    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain('1,024 characters produced')
    rerender(
      <BackgroundTasksStrip
        tasks={[
          {
            id: 'summary',
            kind: 'agent',
            command: 'Summarize context',
            status: 'cancelled',
            startedAt: 1000,
            finishedAt: 2000,
            outputChars: 1024,
          },
        ]}
      />,
    )
    expect(container.textContent).toContain('cancelled · 1s')
    expect(container.textContent).not.toContain('failed')
    expect(container.textContent).not.toContain('done')
  })

  it('clamps non-finite task timestamps to 0s', () => {
    const { container } = render(
      <BackgroundTasksStrip
        tasks={[
          {
            id: 'bad-time',
            kind: 'agent',
            command: 'Check timestamps',
            status: 'done',
            startedAt: Number.NaN,
            finishedAt: Number.NaN,
          },
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain('done · 0s')
    expect(container.textContent).not.toContain('NaN')
  })
})

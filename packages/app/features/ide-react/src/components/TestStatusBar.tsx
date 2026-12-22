/**
 * The tests status bar — a collapsed strip above the commit bar saying how the
 * project's tests stand, and what is running right now.
 *
 * The summary stays visible while the tests browser is closed, so the person
 * can follow a run and reopen its results from the composer.
 *
 * It deliberately borrows the commit bar's chrome — same hairline top border,
 * same `8px 8px 8px 10px` padding, same 12px chevron rotating 90° on expand,
 * same muted `xs` label. The summary opens the tests browser directly; there
 * is no intermediate disclosure or second navigation button.
 *
 * The status mark carries the run's tone; the short label summarises the result.
 * The tests browser contains the full counts, current file and run output.
 *
 * @module
 */

import type { JSX } from 'react'

import type { TestItem } from '@molecule/app-ide-panel-logic'
import type { TestsRunState } from '@molecule/app-ide-panel-logic'
import type { TestsBarTone } from '@molecule/app-ide-panel-logic/panels'
import {
  runningLabel,
  summariseTestsBar,
  testsBarLabel,
  testsChipLabel,
} from '@molecule/app-ide-panel-logic/panels'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'

import { DockStrip, StatusMark, type StatusMarkState } from './DockStrip.js'

/** The shared status mark each tone wears on the chip. */
const TONE_MARK: Record<TestsBarTone, StatusMarkState> = {
  idle: 'todo',
  running: 'active',
  passing: 'done',
  failing: 'failed',
  stopped: 'stopped',
  error: 'failed',
}

/** What the bar needs from its host. */
export interface TestStatusBarProps {
  /** The live run state. */
  run: TestsRunState
  /** The discovered tests, for naming the file that is running. */
  tests: TestItem[]
  /**
   * Legacy expansion state.
   * @deprecated The summary opens the tests browser directly.
   */
  expanded?: boolean
  /**
   * Legacy disclosure callback.
   * @deprecated The summary opens the tests browser directly.
   */
  onToggle?: () => void
  /** Open the tests browser (the `/test` card) — the place runs are started. */
  onOpen: () => void
  /** Stop the run in flight, when one is running. */
  onStop?: (() => void) | undefined
  /** The agent's display name, for a run the agent started. */
  agentName?: string
}

/**
 * Renders the tests status strip.
 *
 * @param props - See {@link TestStatusBarProps}.
 * @returns The bar.
 */
export function TestStatusBar({
  run,
  tests,
  onOpen,
  onStop,
  agentName,
}: TestStatusBarProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const summary = summariseTestsBar(run, tests)
  // A run this panel only watches says who started it; the counts are in the browser.
  const label =
    run.running && run.external ? runningLabel(t, run, agentName) : testsBarLabel(t, summary)

  return (
    <DockStrip
      molId="tests-bar"
      toggleMolId="tests-bar-toggle"
      rootProps={{ 'data-tests-tone': summary.tone }}
      expanded={false}
      onToggle={onOpen}
      onActivate={onOpen}
      label={<span data-mol-id="tests-bar-label">{label}</span>}
      hint={
        summary.tone === 'running' &&
        (summary.currentTest ?? summary.currentFile ?? run.command) ? (
          <span data-mol-id="tests-bar-current">{`· ${summary.currentTest ?? summary.currentFile ?? run.command}`}</span>
        ) : undefined
      }
      actions={
        run.running && onStop ? (
          <button
            type="button"
            data-mol-id="tests-bar-stop"
            className={cm.cn(
              cm.button({ variant: 'solid', color: 'error', size: 'xs' }),
              cm.touchTargetCompact,
            )}
            onClick={(e) => {
              e.stopPropagation()
              onStop()
            }}
          >
            <span className={cm.textSize('sm')} style={{ whiteSpace: 'nowrap' }}>
              {t('ide.testsBar.stop', undefined, { defaultValue: 'Stop' })}
            </span>
          </button>
        ) : undefined
      }
      icon={<StatusMark state={TONE_MARK[summary.tone]} size={14} />}
      chipLabel={run.running && run.external ? label : testsChipLabel(t, summary)}
    />
  )
}

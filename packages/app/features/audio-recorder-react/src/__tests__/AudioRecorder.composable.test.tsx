// @vitest-environment jsdom
/**
 * Composability of `<AudioRecorder>`: the `children` a consumer composes under
 * the recorder, and the `className` it merges onto the root. The same tests run
 * against every framework's port (`check-framework-conformance` holds the titles
 * equal).
 *
 * @module
 */

import { cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { AudioRecorder } from '../index.js'

afterEach(cleanup)

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="recorder-extra">extra</span>'

/** What a rendered recorder shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Renders a recorder and reads its root. */
const renderRecorder = (ui: ReactNode): Rendered => {
  const { container } = render(ui)
  const root = container.querySelector<HTMLElement>('[data-mol-id="audio-recorder"]')
  if (!root) throw new Error('the audio recorder did not render')
  return { markup: root.outerHTML, classes: [...root.classList] }
}

describe('AudioRecorder composability', () => {
  it('renders children at the end of the root, after the recorder controls', () => {
    const plain = renderRecorder(<AudioRecorder onRecorded={() => {}} />)
    const composed = renderRecorder(
      <AudioRecorder onRecorded={() => {}}>
        <span data-mol-id="recorder-extra">extra</span>
      </AudioRecorder>,
    )
    // The same recorder, with the child inside the root after everything the
    // recorder rendered: no wrapper element, nothing else moved.
    expect(composed.markup).toBe(plain.markup.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = renderRecorder(<AudioRecorder onRecorded={() => {}} />).classes
    const merged = renderRecorder(
      <AudioRecorder onRecorded={() => {}} className="parity-cls" />,
    ).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

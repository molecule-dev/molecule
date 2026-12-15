// @vitest-environment jsdom
/**
 * Composability of the Solid `<AudioRecorder>`: the `children` a consumer composes
 * under the recorder, and the `className` it merges onto the root. The same tests
 * run against every framework's port (`check-framework-conformance` holds the
 * titles equal).
 *
 * @module
 */

import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...args: unknown[]) => args.flat().filter(Boolean).join(' '),
    flex: () => 'flex',
    textSize: () => 'text',
    fontWeight: () => 'fw',
    button: (opts?: { variant?: string; color?: string; size?: string }) =>
      `button-${opts?.variant ?? 'solid'}-${opts?.color ?? 'default'}-${opts?.size ?? 'md'}`,
    touchTargetCompact: 'touch-target-compact',
  }),
}))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      let s = opts?.defaultValue ?? _key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          s = s.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return s
    },
  }),
}))

import type { JSX } from 'solid-js'

import { AudioRecorder } from '../AudioRecorder.jsx'
import type { AudioRecorderProps } from '../types.js'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="recorder-extra">extra</span>'

/** What a mounted recorder shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Solid anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a view and reads the recorder it rendered. */
const renderRecorder = (view: () => JSX.Element): Rendered => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  const root = container.querySelector<HTMLElement>('[data-mol-id="audio-recorder"]')
  if (!root) throw new Error('the audio recorder did not render')
  return {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
}

const props = (): AudioRecorderProps => ({ onRecorded: () => {} })

describe('AudioRecorder composability', () => {
  it('renders children at the end of the root, after the recorder controls', () => {
    const plain = renderRecorder(() => <AudioRecorder {...props()} />).markup
    const composed = renderRecorder(() => (
      <AudioRecorder {...props()}>
        <span data-mol-id="recorder-extra">extra</span>
      </AudioRecorder>
    )).markup
    // The same recorder, with the child inside the root after everything the
    // recorder rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = renderRecorder(() => <AudioRecorder {...props()} />).classes
    const merged = renderRecorder(() => (
      <AudioRecorder {...props()} className="parity-cls" />
    )).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

// @vitest-environment jsdom
/**
 * Composability of the Vue `<AudioRecorder>`: the `children` a consumer composes
 * under the recorder (the default slot, or a `children` prop), and the
 * `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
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

import { AudioRecorder } from '../AudioRecorder.js'
import type { AudioRecorderProps } from '../types.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="recorder-extra">extra</span>'

/** What a mounted recorder shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Vue anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts a recorder and reads it. */
const renderRecorder = (props: AudioRecorderProps, children?: VNodeChild[]): Rendered => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(AudioRecorder, props, children) }))
  app.mount(host)
  const root = host.querySelector<HTMLElement>('[data-mol-id="audio-recorder"]')
  if (!root) throw new Error('the audio recorder did not render')
  const rendered: Rendered = {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
  app.unmount()
  host.remove()
  return rendered
}

describe('AudioRecorder composability', () => {
  it('renders children at the end of the root, after the recorder controls', () => {
    const plain = renderRecorder({ onRecorded: () => {} }).markup
    const composed = renderRecorder({ onRecorded: () => {} }, [
      h('span', { 'data-mol-id': 'recorder-extra' }, 'extra'),
    ]).markup
    // The `children` prop carries the same content.
    const fromProp = renderRecorder({
      onRecorded: () => {},
      children: h('span', { 'data-mol-id': 'recorder-extra' }, 'extra'),
    }).markup
    // The same recorder, with the child inside the root after everything the
    // recorder rendered: no wrapper element, nothing else moved.
    for (const markup of [composed, fromProp]) {
      expect(markup).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
    }
  })

  it('merges className onto the root element', () => {
    const plain = renderRecorder({ onRecorded: () => {} }).classes
    const merged = renderRecorder({ onRecorded: () => {}, className: 'parity-cls' }).classes
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

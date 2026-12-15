// @vitest-environment jsdom
/**
 * Composability of `AudioRecorder`: the content a consumer projects under the
 * recorder, and the `className` it merges onto the root. The same tests run
 * against every framework's port (`check-framework-conformance` holds the titles
 * equal).
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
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

vi.mock('@molecule/app-angular', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@molecule/app-angular')
  return {
    ...actual,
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
  }
})

const { AudioRecorder } = await import('../audio-recorder.component.js')

/** A mounted spec host: its recorder, and a teardown. */
interface Mounted {
  /** The rendered recorder (the component's host element). */
  readonly recorder: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/** The content a consumer composes under the recorder. */
const EXTRA = '<span data-mol-id="recorder-extra">extra</span>'

/** The host template: every input bound from `p`, with the composed content inside the recorder. */
const templateWith = (content: string): string =>
  `<div mol-audio-recorder [onRecorded]="p['onRecorded']" [className]="p['className']">${content}</div>`

const mounted: Mounted[] = []

/**
 * Mounts the recorder's host template with the given props and composed content.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param content - The markup projected between the recorder's tags.
 * @returns The mounted recorder.
 */
const mountRecorder = async (props: Record<string, unknown>, content = ''): Promise<Mounted> => {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [AudioRecorder],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: templateWith(content),
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref = createComponent(Host as Type<{ p: Record<string, unknown> }>, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const recorder = host.querySelector<HTMLElement>('[data-mol-id="audio-recorder"]')
  if (!recorder) throw new Error('the audio recorder did not render')
  const m: Mounted = {
    recorder,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
  document.body.innerHTML = ''
})

/** An element's markup without Angular's structural comment anchors. */
const markupOf = (el: HTMLElement): string => el.outerHTML.replace(/<!--[^>]*-->/g, '')

const props = (): Record<string, unknown> => ({ onRecorded: () => {} })

describe('AudioRecorder composability', () => {
  it('renders children at the end of the root, after the recorder controls', async () => {
    const plain = markupOf((await mountRecorder(props())).recorder)
    const composed = markupOf((await mountRecorder(props(), EXTRA)).recorder)
    // The same recorder, with the projected content inside the root after
    // everything the recorder rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', async () => {
    const plain = [...(await mountRecorder(props())).recorder.classList]
    const merged = [
      ...(await mountRecorder({ ...props(), className: 'parity-cls' })).recorder.classList,
    ]
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})

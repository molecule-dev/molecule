// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ImageGalleryEditor` — a port of
 * `@molecule/app-image-gallery-editor-react/src/__tests__/smoke.test.ts`:
 * the same behavioral assertions, rendered with Vue in jsdom.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-grid`,
// `cm-trackingWide`) without naming the class of any styling library: the
// prefix keeps a member whose name is also a class (`cm-flex`) apart from it.
// It also records every token it handed out: a class in the markup that is not
// one of them was written by the component itself, which `ownClasses` finds —
// the same mock the React tests use.
const given = vi.hoisted(() => new Set<string>())
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// Icon mock: record the glyph name — proves the editor renders real SVG <Icon>
// glyphs, not a raw font ligature span. ConfirmDialog shows its title while
// open. (The mocked cm values are functions, so a function class token is
// called, the way the mock's own `cn` unwraps one.)
vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  const Icon = defineComponent({
    props: {
      name: { type: String, required: true },
      className: { type: null, default: undefined },
    },
    setup(props) {
      return () =>
        h('i', {
          'data-icon': props.name,
          class: typeof props.className === 'function' ? props.className() : props.className,
        })
    },
  })
  const ConfirmDialog = defineComponent({
    props: { open: Boolean, title: { type: null, default: undefined } },
    setup(props) {
      return () => (props.open ? h('div', { 'data-confirm-dialog': '' }, props.title) : null)
    },
  })
  return { ...(await importOriginal<Record<string, unknown>>()), Icon, ConfirmDialog }
})

// Translations the bonded i18n provider would supply: each key maps to a
// marked string, so a default that bypassed t() would show up as plain English.
vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string) => `«${key}»`,
  }),
}))

import { type Component, createApp, defineComponent, h } from 'vue'

const { ImageGalleryEditor } = await import('../ImageGalleryEditor.js')

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Renders the editor with the given props and returns the markup it produced.
 *
 * @param props - The props to pass.
 * @returns The rendered markup.
 */
const html = (component: Component, props: Record<string, unknown>): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component, props) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

/** Every class token carried by a `class="…"` attribute in the markup. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

describe('ImageGalleryEditor', () => {
  const baseSlots: (string | null)[] = [null, 'https://img/1.png', null]

  it('keeps the default file picker when both slots and children are omitted', () => {
    const markup = html(ImageGalleryEditor, {})
    expect(markup).toContain('data-mol-id="image-gallery-editor-dropzone"')
    expect(markup).toContain('type="file"')
    expect(markup).not.toContain('data-mol-id="image-gallery-editor-slot-')
  })

  it('renders a styled compound child directly inside a custom gallery', async () => {
    const { ImageGalleryEditorStatus } = await import('../index.js')
    const markup = html(ImageGalleryEditor, {
      className: 'custom-gallery',
      children: h(
        ImageGalleryEditorStatus,
        { className: 'custom-status', dataMolId: 'save-state' },
        { default: () => 'Saved' },
      ),
    })
    const host = document.createElement('div')
    host.innerHTML = markup
    const status = host.querySelector(
      'section.custom-gallery > p.custom-status.cm-textMuted[data-mol-id="save-state"]',
    )
    expect(status?.textContent).toBe('Saved')
    expect(host.querySelector('section')?.childElementCount).toBe(1)
  })

  it('module imports without throwing', async () => {
    const mod = await import('../index.js')
    expect(mod).toBeDefined()
    expect(typeof mod.ImageGalleryEditor).toBe('object')
  })

  it('hides the file input via a real display:none style, with no class of its own', () => {
    const markup = html(ImageGalleryEditor, { slots: baseSlots, onChange: () => {} })
    const input = markup.match(/<input[^>]*type="file"[^>]*>/)?.[0] ?? ''
    expect(input).not.toBe('')
    // Inline display:none actually hides it out of the box (generates nothing).
    expect(input).toMatch(/style="[^"]*display:\s*none/)
    // ...and nothing the ClassMap never gave: any class the editor wrote itself
    // would show up here.
    expect(ownClasses(input)).toEqual([])
  })

  it('styles every element through cm.* tokens — no class outside the ClassMap', () => {
    const markup = html(ImageGalleryEditor, {
      slots: baseSlots,
      onChange: () => {},
      counter: '1 / 3',
      statusMessage: 'Uploading',
    })
    // Real cm tokens present (the mock echoes each member into `cm-<member>`).
    expect(markup).toContain('cm-surfaceSecondary')
    expect(markup).toContain('cm-grid')
    expect(markup).toContain('cm-flex')
    expect(markup).toContain('cm-trackingWide') // cm.trackingWide
    // Nothing outside the ClassMap: any class the editor (or an element it
    // renders) wrote itself would be listed here.
    expect(ownClasses(markup)).toEqual([])
  })

  it('renders real SVG Icon glyphs (upload / trash / image), not font ligatures', () => {
    const markup = html(ImageGalleryEditor, {
      slots: ['https://img/1.png', null],
      onChange: () => {},
    })
    expect(markup).toContain('data-icon="upload"') // drop zone
    expect(markup).toContain('data-icon="trash"') // filled-slot delete affordance
    expect(markup).toContain('data-icon="image"') // empty slot (default emptySlotIcon)
  })

  it('honors a custom emptySlotIcon', () => {
    const markup = html(ImageGalleryEditor, {
      slots: [null],
      onChange: () => {},
      emptySlotIcon: 'star',
    })
    expect(markup).toContain('data-icon="star"')
  })

  it('renders header, counter and status message content', () => {
    const markup = html(ImageGalleryEditor, {
      slots: [null],
      onChange: () => {},
      counter: '0 / 24',
      statusMessage: 'Saved',
    })
    expect(markup).toContain('0 / 24')
    expect(markup).toContain('Saved')
    expect(markup).toContain('data-mol-id="image-gallery-editor-status"')
  })
})

// @vitest-environment jsdom
/**
 * Markup tests for the Svelte tag input — the port of
 * `@molecule/app-tag-input-react/src/__tests__/tag-input.test.tsx`: the same
 * test names and the same behavioral assertions, mounted with Svelte in jsdom.
 *
 * @module
 */

import { type Component, flushSync, mount, type Snippet, unmount } from 'svelte'
import { createRawSnippet } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as AppUi from '@molecule/app-ui'

vi.mock('@molecule/app-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof AppUi>()
  return {
    ...actual,
    getClassMap: () => actual.createEchoClassMap(),
  }
})

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

const { default: FormFieldHarness } = await import('./FormFieldHarness.svelte')
const { default: TagChip } = await import('../TagChip.svelte')
const { default: TagInput } = await import('../TagInput.svelte')

/** A snippet rendering fixed markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const mounted: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
})

/**
 * Mounts a component and returns the markup it produced.
 *
 * @param component - The component to mount.
 * @param props - Its props.
 * @returns The host's innerHTML.
 */
const renderMarkup = <Props extends object>(component: Component<Props>, props: Props): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  mounted.push(mount(component, { target: host, props }))
  flushSync()
  return host.innerHTML
}

describe('TagChip', () => {
  it('renders its children', () => {
    const markup = renderMarkup(TagChip, { children: raw('react') })
    expect(markup).toContain('react')
  })

  it('renders the remove button only when onRemove is supplied', () => {
    const removable = renderMarkup(TagChip, { children: raw('x'), onRemove: () => {} })
    expect(removable).toContain('<button')
    expect(removable).toContain('aria-label="Remove"')
    expect(removable).toContain('×')
    const plain = renderMarkup(TagChip, { children: raw('x') })
    expect(plain).not.toContain('<button')
  })

  it('forwards className', () => {
    const markup = renderMarkup(TagChip, { children: raw('x'), className: 'chip-cls' })
    expect(markup).toContain('chip-cls')
  })
})

describe('TagInput', () => {
  it('renders one TagChip per value', () => {
    const markup = renderMarkup(TagInput, { value: ['react', 'vue'], onChange: () => {} })
    expect(markup).toContain('react')
    expect(markup).toContain('vue')
  })

  it('renders a remove button on each tag chip', () => {
    const markup = renderMarkup(TagInput, { value: ['a', 'b'], onChange: () => {} })
    expect(markup.match(/aria-label="Remove"/g) ?? []).toHaveLength(2)
  })

  it('renders the text input with the default placeholder', () => {
    const markup = renderMarkup(TagInput, { value: [], onChange: () => {} })
    expect(markup).toContain('placeholder="Add a tag')
  })

  it('honours a custom placeholder', () => {
    const markup = renderMarkup(TagInput, {
      value: [],
      onChange: () => {},
      placeholder: 'Type a label',
    })
    expect(markup).toContain('placeholder="Type a label"')
  })

  it('forwards className onto the outer wrapper', () => {
    const markup = renderMarkup(TagInput, { value: [], onChange: () => {}, className: 'ti-cls' })
    expect(markup).toContain('ti-cls')
  })

  it('forwards id, aria-label, aria-labelledby, aria-describedby, and aria-invalid onto the text input', () => {
    const markup = renderMarkup(TagInput, {
      value: [],
      onChange: () => {},
      id: 'post-tags',
      'aria-label': 'Post tags',
      'aria-labelledby': 'tags-heading',
      'aria-describedby': 'tags-help',
      'aria-invalid': true,
    })
    expect(markup).toMatch(/<input[^>]*id="post-tags"/)
    expect(markup).toMatch(/<input[^>]*aria-label="Post tags"/)
    expect(markup).toMatch(/<input[^>]*aria-labelledby="tags-heading"/)
    expect(markup).toMatch(/<input[^>]*aria-describedby="tags-help"/)
    expect(markup).toMatch(/<input[^>]*aria-invalid="true"/)
  })

  it('receives id, aria-describedby, and aria-invalid automatically from FormField', () => {
    const markup = renderMarkup(FormFieldHarness, {
      label: 'Tags',
      error: 'Add at least one tag',
    })
    const labelFor = markup.match(/<label[^>]*for="([^"]+)"/)?.[1]
    const errorId = markup.match(/<p[^>]*id="([^"]+)"[^>]*>Add at least one tag<\/p>/)?.[1]
    expect(labelFor).toBeTruthy()
    expect(errorId).toBeTruthy()
    expect(markup).toMatch(new RegExp(`<input[^>]*id="${labelFor}"`))
    expect(markup).toMatch(new RegExp(`<input[^>]*aria-describedby="${errorId}"`))
    expect(markup).toMatch(/<input[^>]*aria-invalid="true"/)

    const hintMarkup = renderMarkup(FormFieldHarness, {
      label: 'Tags',
      hint: 'Press Enter to add',
      ariaDescribedBy: 'extra-note',
    })
    const hintId = hintMarkup.match(/<p[^>]*id="([^"]+)"[^>]*>Press Enter to add<\/p>/)?.[1]
    expect(hintId).toBeTruthy()
    expect(hintMarkup).toMatch(new RegExp(`<input[^>]*aria-describedby="extra-note ${hintId}"`))
    expect(hintMarkup).not.toMatch(/<input[^>]*aria-invalid="true"/)
  })

  it('applies classNames to root, input, and chips', () => {
    const markup = renderMarkup(TagInput, {
      value: ['react'],
      onChange: () => {},
      className: 'ti-cls',
      classNames: { root: 'root-cls', input: 'input-cls', chip: 'chip-cls' },
    })
    expect(markup).toMatch(/^<div[^>]*class="[^"]*ti-cls[^"]*root-cls[^"]*"/)
    expect(markup).toMatch(/<input[^>]*class="[^"]*input-cls[^"]*"/)
    expect(markup).toMatch(/<span[^>]*class="[^"]*chip-cls[^"]*"/)
  })

  it('uses renderTag to render custom tag markup and supports removal', () => {
    const onChange = vi.fn()
    let removeFirst: (() => void) | undefined
    const markup = renderMarkup(TagInput, {
      value: ['alpha', 'beta'],
      onChange,
      renderTag: createRawSnippet(
        (tag: () => string, index: () => number, remove: () => () => void) => {
          if (index() === 0) removeFirst = remove()
          return {
            render: () => `<b data-custom-tag="${index()}">#${tag()}</b>`,
          }
        },
      ),
    })
    expect(markup).toContain('<b data-custom-tag="0">#alpha</b>')
    expect(markup).toContain('<b data-custom-tag="1">#beta</b>')
    expect(markup).not.toContain('aria-label="Remove"')
    removeFirst?.()
    expect(onChange).toHaveBeenCalledWith(['beta'])
  })

  it('renders custom children inside the tag input container', () => {
    const markup = renderMarkup(TagInput, {
      value: ['react'],
      onChange: () => {},
      children: raw('<span data-tag-count="">1/5</span>'),
    })
    expect(markup).toContain('react')
    expect(markup).toContain('data-tag-count=""')
    expect(markup).toContain('1/5')
  })
})

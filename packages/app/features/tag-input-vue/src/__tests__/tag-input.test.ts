// @vitest-environment jsdom
/**
 * Markup tests for the Vue tag input — the port of
 * `@molecule/app-tag-input-react/src/__tests__/tag-input.test.tsx`: the same
 * test names and the same behavioral assertions, rendered with Vue in jsdom.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `roundedFull`), so tests can assert which cm.* class was applied without a
// real bond — the same mock the React tests use.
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
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

import { TagChip } from '../TagChip.js'
import { TagInput } from '../TagInput.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts a tree and returns the markup it produced.
 *
 * @param tree - The view to render.
 * @returns The host's innerHTML.
 */
const render = (tree: () => VNodeChild): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: tree }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('TagChip', () => {
  it('renders its children', () => {
    const markup = render(() => h(TagChip, null, { default: () => 'react' }))
    expect(markup).toContain('react')
  })

  it('renders the remove button only when onRemove is supplied', () => {
    const removable = render(() => h(TagChip, { onRemove: () => {} }, { default: () => 'x' }))
    expect(removable).toContain('<button')
    expect(removable).toContain('aria-label="Remove"')
    expect(removable).toContain('×')
    const plain = render(() => h(TagChip, null, { default: () => 'x' }))
    expect(plain).not.toContain('<button')
  })

  it('forwards className', () => {
    const markup = render(() => h(TagChip, { className: 'chip-cls' }, { default: () => 'x' }))
    expect(markup).toContain('chip-cls')
  })
})

describe('TagInput', () => {
  it('renders one TagChip per value', () => {
    const markup = render(() => h(TagInput, { value: ['react', 'vue'], onChange: () => {} }))
    expect(markup).toContain('react')
    expect(markup).toContain('vue')
  })

  it('renders a remove button on each tag chip', () => {
    const markup = render(() => h(TagInput, { value: ['a', 'b'], onChange: () => {} }))
    expect(markup.match(/aria-label="Remove"/g) ?? []).toHaveLength(2)
  })

  it('renders the text input with the default placeholder', () => {
    const markup = render(() => h(TagInput, { value: [], onChange: () => {} }))
    expect(markup).toContain('placeholder="Add a tag')
  })

  it('honours a custom placeholder', () => {
    const markup = render(() =>
      h(TagInput, { value: [], onChange: () => {}, placeholder: 'Type a label' }),
    )
    expect(markup).toContain('placeholder="Type a label"')
  })

  it('forwards className onto the outer wrapper', () => {
    const markup = render(() => h(TagInput, { value: [], onChange: () => {}, className: 'ti-cls' }))
    expect(markup).toContain('ti-cls')
  })

  it('forwards id, aria-label, and aria-labelledby onto the text input', () => {
    const markup = render(() =>
      h(TagInput, {
        value: [],
        onChange: () => {},
        id: 'post-tags',
        'aria-label': 'Post tags',
        'aria-labelledby': 'tags-heading',
      }),
    )
    expect(markup).toMatch(/<input[^>]*id="post-tags"/)
    expect(markup).toMatch(/<input[^>]*aria-label="Post tags"/)
    expect(markup).toMatch(/<input[^>]*aria-labelledby="tags-heading"/)
  })

  it('applies classNames to root, input, and chips', () => {
    const markup = render(() =>
      h(TagInput, {
        value: ['react'],
        onChange: () => {},
        className: 'ti-cls',
        classNames: { root: 'root-cls', input: 'input-cls', chip: 'chip-cls' },
      }),
    )
    expect(markup).toMatch(/^<div[^>]*class="[^"]*ti-cls[^"]*root-cls[^"]*"/)
    expect(markup).toMatch(/<input[^>]*class="[^"]*input-cls[^"]*"/)
    expect(markup).toMatch(/<span[^>]*class="[^"]*chip-cls[^"]*"/)
  })

  it('uses renderTag to render custom tag markup and supports removal', () => {
    const onChange = vi.fn()
    let removeFirst: (() => void) | undefined
    const markup = render(() =>
      h(TagInput, {
        value: ['alpha', 'beta'],
        onChange,
        renderTag: (tag, index, remove) => {
          if (index === 0) removeFirst = remove
          return h('b', { 'data-custom-tag': String(index) }, `#${tag}`)
        },
      }),
    )
    expect(markup).toContain('<b data-custom-tag="0">#alpha</b>')
    expect(markup).toContain('<b data-custom-tag="1">#beta</b>')
    expect(markup).not.toContain('aria-label="Remove"')
    removeFirst?.()
    expect(onChange).toHaveBeenCalledWith(['beta'])
  })

  it('renders custom children inside the tag input container', () => {
    const slotMarkup = render(() =>
      h(
        TagInput,
        { value: ['react'], onChange: () => {} },
        { default: () => h('span', { 'data-tag-count': '' }, '1/5') },
      ),
    )
    expect(slotMarkup).toContain('react')
    expect(slotMarkup).toContain('data-tag-count=""')
    expect(slotMarkup).toContain('1/5')

    const propMarkup = render(() =>
      h(TagInput, {
        value: ['react'],
        onChange: () => {},
        children: h('span', { 'data-tag-count': '' }, '1/5'),
      }),
    )
    expect(propMarkup).toContain('data-tag-count=""')
    expect(propMarkup).toContain('1/5')
  })
})

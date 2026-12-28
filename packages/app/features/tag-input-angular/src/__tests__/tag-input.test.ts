// @vitest-environment jsdom
/**
 * Markup tests for the Angular tag input — the port of
 * `@molecule/app-tag-input-react/src/__tests__/tag-input.test.tsx`: the same
 * test names and the same behavioral assertions, mounted through Angular's
 * real renderer in jsdom.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as AppUi from '@molecule/app-ui'

vi.mock('@molecule/app-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof AppUi>()
  return {
    ...actual,
    getClassMap: () => actual.createEchoClassMap(),
  }
})

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

// The compiler first: TagInput imports `@angular/common`, whose partially
// compiled injectables need the JIT compiler at module-evaluation time.
const { mountHost } = await import('./mount.js')
const { FormField } = await import('@molecule/app-ui-angular')
const { TagChip } = await import('../tag-chip.component.js')
const { TagInput } = await import('../tag-input.component.js')

const mounted: Array<Awaited<ReturnType<typeof mountHost>>> = []

afterEach(async () => {
  for (const item of mounted.splice(0)) await item.destroy()
  document.body.innerHTML = ''
})

/**
 * Mounts a host template and returns its markup.
 *
 * @param template - The host template.
 * @param imports - The standalone components it uses.
 * @param props - The props the template binds.
 * @returns The host's innerHTML.
 */
const render = async (
  template: string,
  imports: Parameters<typeof mountHost>[1],
  props: Record<string, unknown> = {},
): Promise<string> => {
  const item = await mountHost(template, imports, props)
  mounted.push(item)
  return item.host.innerHTML
}

const chip = (body: string, props: string): string => `<span mol-tag-chip ${props}>${body}</span>`

const input = (props: string): string => `<div mol-tag-input ${props}></div>`

describe('TagChip', () => {
  it('renders its children', async () => {
    const markup = await render(chip('react', ''), [TagChip])
    expect(markup).toContain('react')
  })

  it('renders the remove button only when onRemove is supplied', async () => {
    const removable = await render(chip('x', `[onRemove]="p['onRemove']"`), [TagChip], {
      onRemove: () => {},
    })
    expect(removable).toContain('<button')
    expect(removable).toContain('aria-label="Remove"')
    expect(removable).toContain('×')
    const plain = await render(chip('x', ''), [TagChip])
    expect(plain).not.toContain('<button')
  })

  it('forwards className', async () => {
    const markup = await render(chip('x', `[className]="p['className']"`), [TagChip], {
      className: 'chip-cls',
    })
    expect(markup).toContain('chip-cls')
  })

  it('keeps a consumer list in order when an item is inserted in the middle of children', async () => {
    const m = await mountHost(
      `<span mol-tag-chip>@for (x of p['xs']; track x) {<b>{{ x }}</b>}</span>`,
      [TagChip],
      { xs: ['a', 'c'] },
    )
    mounted.push(m)
    const labels = (): (string | null)[] =>
      Array.from(m.host.querySelectorAll('b')).map((el) => el.textContent)
    expect(labels()).toEqual(['a', 'c'])
    await m.setProps({ xs: ['a', 'b', 'c'] })
    expect(labels()).toEqual(['a', 'b', 'c'])
    await m.setProps({ xs: ['a', 'c'] })
    expect(labels()).toEqual(['a', 'c'])
  })

  it('moves the label into the label button while the chip holds both actions, and back', async () => {
    const m = await mountHost(
      `<span mol-tag-chip [onClick]="p['onClick']" [onRemove]="p['onRemove']">react</span>`,
      [TagChip],
      { onClick: () => {} },
    )
    mounted.push(m)
    // React: a chip with one action IS the control — no label button.
    expect(m.host.querySelector('button')).toBeNull()
    await m.setProps({ onRemove: () => {} })
    const buttons = m.host.querySelectorAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.textContent).toContain('react')
    await m.setProps({ onRemove: undefined })
    expect(m.host.querySelector('button')).toBeNull()
  })

  it("renders React's elements with no host or capture element of its own", async () => {
    const m = await mountHost(
      `<i>a</i><span mol-tag-chip [onRemove]="p['onRemove']"><b data-label>react</b></span><i>b</i>`,
      [TagChip],
      {},
    )
    mounted.push(m)
    const children = (): string[] =>
      Array.from(m.host.children).map((child) => child.tagName.toLowerCase())
    // The host IS React's outer <span>; it stays between the siblings.
    expect(children()).toEqual(['i', 'span', 'i'])
    // The projected label is a direct child of the label span, not a capture span.
    const chip = m.host.querySelector('span[mol-tag-chip]') as HTMLElement
    const label = chip.firstElementChild as HTMLElement
    const projected = m.host.querySelector('[data-label]') as HTMLElement
    expect(projected.parentElement).toBe(label)
    // Toggling `onRemove` adds the remove button inside the chip, without a sibling.
    expect(chip.querySelector('button')).toBeNull()
    await m.setProps({ onRemove: () => {} })
    expect(children()).toEqual(['i', 'span', 'i'])
    expect(chip.querySelector('button')).not.toBeNull()
  })
})

describe('TagInput', () => {
  it('renders one TagChip per value', async () => {
    const markup = await render(
      input(`[value]="p['value']" [onChange]="p['onChange']"`),
      [TagInput],
      { value: ['react', 'vue'], onChange: () => {} },
    )
    expect(markup).toContain('react')
    expect(markup).toContain('vue')
  })

  it('renders a remove button on each tag chip', async () => {
    const markup = await render(
      input(`[value]="p['value']" [onChange]="p['onChange']"`),
      [TagInput],
      { value: ['a', 'b'], onChange: () => {} },
    )
    expect(markup.match(/aria-label="Remove"/g) ?? []).toHaveLength(2)
  })

  it('renders the text input with the default placeholder', async () => {
    const markup = await render(
      input(`[value]="p['value']" [onChange]="p['onChange']"`),
      [TagInput],
      { value: [], onChange: () => {} },
    )
    expect(markup).toContain('placeholder="Add a tag')
  })

  it('honours a custom placeholder', async () => {
    const markup = await render(
      input(`[value]="p['value']" [onChange]="p['onChange']" [placeholder]="p['placeholder']"`),
      [TagInput],
      { value: [], onChange: () => {}, placeholder: 'Type a label' },
    )
    expect(markup).toContain('placeholder="Type a label"')
  })

  it('forwards className onto the outer wrapper', async () => {
    const markup = await render(
      input(`[value]="p['value']" [onChange]="p['onChange']" [className]="p['className']"`),
      [TagInput],
      { value: [], onChange: () => {}, className: 'ti-cls' },
    )
    expect(markup).toContain('ti-cls')
  })

  it('forwards id, aria-label, aria-labelledby, aria-describedby, and aria-invalid onto the text input', async () => {
    const markup = await render(
      input(
        `[value]="p['value']" [onChange]="p['onChange']" [id]="p['id']" [aria-label]="p['ariaLabel']" [aria-labelledby]="p['ariaLabelledBy']" [aria-describedby]="p['ariaDescribedBy']" [aria-invalid]="p['ariaInvalid']"`,
      ),
      [TagInput],
      {
        value: [],
        onChange: () => {},
        id: 'post-tags',
        ariaLabel: 'Post tags',
        ariaLabelledBy: 'tags-heading',
        ariaDescribedBy: 'tags-help',
        ariaInvalid: true,
      },
    )
    expect(markup).toMatch(/<input[^>]*id="post-tags"/)
    expect(markup).toMatch(/<input[^>]*aria-label="Post tags"/)
    expect(markup).toMatch(/<input[^>]*aria-labelledby="tags-heading"/)
    expect(markup).toMatch(/<input[^>]*aria-describedby="tags-help"/)
    expect(markup).toMatch(/<input[^>]*aria-invalid="true"/)
  })

  it('receives id, aria-describedby, and aria-invalid automatically from FormField', async () => {
    const markup = await render(
      `<div mol-form-field [label]="p['label']" [error]="p['error']"><div mol-tag-input [value]="p['value']" [onChange]="p['onChange']"></div></div>`,
      [FormField, TagInput],
      { label: 'Tags', error: 'Add at least one tag', value: [], onChange: () => {} },
    )
    const labelFor = markup.match(/<label[^>]*for="([^"]+)"/)?.[1]
    const errorId = markup.match(/<p[^>]*id="([^"]+)"[^>]*>Add at least one tag<\/p>/)?.[1]
    expect(labelFor).toBeTruthy()
    expect(errorId).toBeTruthy()
    expect(markup).toMatch(new RegExp(`<input[^>]*id="${labelFor}"`))
    expect(markup).toMatch(new RegExp(`<input[^>]*aria-describedby="${errorId}"`))
    expect(markup).toMatch(/<input[^>]*aria-invalid="true"/)

    const hintMarkup = await render(
      `<div mol-form-field [label]="p['label']" [hint]="p['hint']"><div mol-tag-input [value]="p['value']" [onChange]="p['onChange']" [aria-describedby]="p['ariaDescribedBy']"></div></div>`,
      [FormField, TagInput],
      {
        label: 'Tags',
        hint: 'Press Enter to add',
        value: [],
        onChange: () => {},
        ariaDescribedBy: 'extra-note',
      },
    )
    const hintId = hintMarkup.match(/<p[^>]*id="([^"]+)"[^>]*>Press Enter to add<\/p>/)?.[1]
    expect(hintId).toBeTruthy()
    expect(hintMarkup).toMatch(new RegExp(`<input[^>]*aria-describedby="extra-note ${hintId}"`))
    expect(hintMarkup).not.toMatch(/<input[^>]*aria-invalid="true"/)
  })

  it('applies classNames to root, input, and chips', async () => {
    const markup = await render(
      input(
        `[value]="p['value']" [onChange]="p['onChange']" [className]="p['className']" [classNames]="p['classNames']"`,
      ),
      [TagInput],
      {
        value: ['react'],
        onChange: () => {},
        className: 'ti-cls',
        classNames: { root: 'root-cls', input: 'input-cls', chip: 'chip-cls' },
      },
    )
    const rootClass = markup.match(/^<div[^>]*class="([^"]*)"/)?.[1] ?? ''
    expect(rootClass).toContain('ti-cls')
    expect(rootClass).toContain('root-cls')
    expect(markup).toMatch(/<input[^>]*class="[^"]*input-cls[^"]*"/)
    expect(markup).toMatch(/<span[^>]*class="[^"]*chip-cls[^"]*"/)
  })

  it('uses renderTag to render custom tag markup and supports removal', async () => {
    const onChange = vi.fn()
    const item = await mountHost(
      `<ng-template #customTag let-tag let-i="index" let-remove="remove"><b [attr.data-custom-tag]="i">#{{ tag }}<button type="button" [attr.data-rm]="i" (click)="remove()">x</button></b></ng-template><div mol-tag-input [value]="p['value']" [onChange]="p['onChange']" [renderTag]="customTag"></div>`,
      [TagInput],
      { value: ['alpha', 'beta'], onChange },
    )
    mounted.push(item)
    expect(item.host.innerHTML).toContain('data-custom-tag="0"')
    expect(item.host.innerHTML).toContain('#alpha')
    expect(item.host.innerHTML).toContain('data-custom-tag="1"')
    expect(item.host.innerHTML).toContain('#beta')
    expect(item.host.innerHTML).not.toContain('aria-label="Remove"')
    const removeBtn = item.host.querySelector<HTMLButtonElement>('button[data-rm="0"]')
    expect(removeBtn).not.toBeNull()
    removeBtn?.click()
    expect(onChange).toHaveBeenCalledWith(['beta'])
  })

  it('renders custom children inside the tag input container', async () => {
    const markup = await render(
      `<div mol-tag-input [value]="p['value']" [onChange]="p['onChange']"><span data-tag-count="">1/5</span></div>`,
      [TagInput],
      { value: ['react'], onChange: () => {} },
    )
    expect(markup).toContain('react')
    expect(markup).toContain('data-tag-count=""')
    expect(markup).toContain('1/5')
  })
})

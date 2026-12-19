// @vitest-environment jsdom
import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
import { expect, it } from 'vitest'

import * as binding from '@molecule/app-angular'
import { createAngularAdapter } from '@molecule/app-framework-conformance/adapters/angular'
import { hashClassToken, type UICase } from '@molecule/app-framework-conformance/ui'
import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import * as kit from '../index.js'

const adapter = createAngularAdapter({ exports: kit, binding })
const children = [{ tag: 'strong', children: ['Composed'] }]
const className = 'composed'

it('renders composed children and merges custom classes', async () => {
  /**
   * Renders through a consumer host and reads the DOM after each interaction.
   * @param component - Public kit export.
   * @param options - Consumer props, slots and interactions.
   * @returns The mounted and updated DOM snapshots.
   */
  async function render(component: string, options: Partial<UICase> = {}): Promise<Document[]> {
    const result = await adapter.run(component, {
      name: `composed ${component}`,
      children,
      ...options,
      props: { className, ...options.props },
    })
    return result.snapshots.map((snapshot) =>
      new DOMParser().parseFromString(snapshot, 'text/html'),
    )
  }

  for (const component of ['EmptyState', 'PageHeader']) {
    const regionInputs =
      component === 'PageHeader' ? { actions: 'Action' } : { icon: 'Icon', action: 'Action' }
    const [legacy] = await render(component, { children: undefined, props: regionInputs })
    expect(legacy!.querySelector('h1,h2')?.textContent?.trim()).toBe('')
    expect(legacy!.body.textContent).not.toContain('Action')
    const [regions] = await render(component, { props: regionInputs })
    expect(regions!.body.textContent).toContain('Action')
    const [projected] = await render(component, {
      children: undefined,
      slots: { [component === 'PageHeader' ? 'actions' : 'action']: ['Named action'] },
    })
    expect(projected!.body.textContent).toContain('Named action')
    const [bound] = await render(component, {
      children: undefined,
      props: { children: { $nodes: [{ tag: 'em', children: ['Bound'] }] } },
    })
    expect(bound!.body.firstElementChild?.children).toHaveLength(1)
    expect(bound!.querySelector('em')?.textContent?.trim()).toBe('Bound')

    const [plain] = await render(component)
    const root = plain!.body.firstElementChild!
    expect(root.children).toHaveLength(1)
    expect(root.firstElementChild?.tagName).toBe('STRONG')
    expect(root.classList.length).toBeGreaterThan(1)
    expect(root.classList.contains(hashClassToken(className))).toBe(true)
    const [mixed] = await render(component, { props: { title: 'Legacy', description: 'Details' } })
    expect(mixed!.body.querySelector('h1,h2')?.textContent?.trim()).toBe('Legacy')
    expect(mixed!.body.querySelector('p')?.textContent?.trim()).toBe('Details')
    expect(mixed!.body.firstElementChild?.lastElementChild?.tagName).toBe('STRONG')
  }

  const cases: Array<[string, Partial<UICase>, string]> = [
    ['Accordion', {}, 'div > strong'],
    ['Avatar', { props: { name: 'Ada' } }, 'div > div + strong'],
    ['Tabs', { props: { items: [] } }, '[role="tablist"] + strong'],
    ['Table', { props: { columns: [], data: [] } }, 'div > table + strong'],
    ['Dropdown', { props: { open: true }, slots: { trigger: ['Menu'] } }, '[role="menu"] > strong'],
    ['LanguagePicker', {}, 'button > strong:only-child'],
    ['ThemeToggle', { context: { theme: 'light' } }, 'button > strong:only-child'],
    ['ConfirmDialog', { props: { open: true, title: 'Confirm' } }, '[role="dialog"] strong'],
    ['PromptDialog', { props: { open: true, title: 'Enter name' } }, '[role="dialog"] strong'],
    [
      'OptimisticToggleButton',
      { props: { value: false, activeLabel: 'Undo', inactiveLabel: 'Save' } },
      'button[aria-label="Save"] > strong:only-child',
    ],
    [
      'ResponsiveAppShell',
      {
        children: [
          {
            component: 'ResponsiveAppShellTopBar',
            props: { className },
            slots: { brand: ['Brand'], actions: ['Actions'] },
            children,
          },
        ],
      },
      'header > div + strong + div',
    ],
  ]
  for (const [component, options, selector] of cases) {
    const [doc] = await render(component, options)
    expect(doc!.querySelector(selector), component).toBeTruthy()
    const classTarget = component.endsWith('Dialog')
      ? '[role="dialog"]'
      : component === 'Table'
        ? 'table'
        : component === 'ResponsiveAppShell'
          ? 'header'
          : component === 'Dropdown'
            ? '[role="menu"]'
            : '*'
    expect(
      doc!.querySelector(`${classTarget}.${hashClassToken(className)}`),
      component,
    ).toBeTruthy()
  }

  const toggleLabels = {
    activeLabel: [{ tag: 'em', children: ['Unsave'] }],
    inactiveLabel: [{ tag: 'em', children: ['Save'] }],
  }
  const toggle = {
    slots: toggleLabels,
    children: [{ tag: 'i', attrs: { 'aria-hidden': 'true' } }],
    props: { value: false },
  }
  const states = await render('OptimisticToggleButton', {
    ...toggle,
    interactions: [{ type: 'props', props: { value: true } }],
  })
  for (const [index, doc] of states.entries()) {
    const button = doc.querySelector('button')!
    const label = doc.getElementById(button.getAttribute('aria-labelledby')!)
    expect(label?.parentElement).toBe(button)
    expect(label?.querySelector('em')?.textContent?.trim()).toBe(index === 0 ? 'Save' : 'Unsave')
    expect(button.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
  }
  const [explicit] = await render('OptimisticToggleButton', {
    ...toggle,
    props: { ...toggle.props, 'aria-label': 'Explicit name' },
  })
  expect(explicit!.querySelector('button')?.getAttribute('aria-label')).toBe('Explicit name')
  expect(explicit!.querySelector('button[aria-labelledby],button em')).toBeNull()
  const [referenced] = await render('OptimisticToggleButton', {
    ...toggle,
    props: { ...toggle.props, 'aria-labelledby': 'external' },
  })
  expect(referenced!.querySelector('button')?.hasAttribute('aria-labelledby')).toBe(true)
  expect(referenced!.querySelector('button em')).toBeNull()

  const [idle, armed] = await render('ConfirmButton', {
    props: { label: 'Legacy', confirmLabel: 'Really?' },
    interactions: [{ type: 'click', selector: 'button' }],
  })
  expect(idle!.querySelector('button > strong:only-child')?.textContent?.trim()).toBe('Composed')
  expect(armed!.querySelector('button')?.textContent?.trim()).toBe('Really?')

  const [menu] = await render('UserMenuPopover', {
    context: { auth: { status: 'authenticated', user: { id: '1', name: 'Ada' } } },
    children: ['UserMenuPopoverTrigger', 'UserMenuPopoverSignOut'].map((component) => ({
      component,
      props: { className },
      children,
    })),
  })
  expect(
    menu!.querySelectorAll(`button.${hashClassToken(className)} > strong:only-child`),
  ).toHaveLength(2)
}, 30_000)

it('keeps symmetric padding without inputPadRight/Left and aligns inside label on Select align="center" and align="right"', async () => {
  setClassMap(createEchoClassMap())
  setIconSet({ 'chevron-down': { paths: [{ d: 'M6 9l6 6 6-6' }] } })
  const centeredResult = await adapter.run('Select', {
    name: 'select align center',
    props: {
      id: 'plan',
      label: 'Plan',
      align: 'center',
      options: [{ value: 'free', label: 'Free' }],
      value: 'free',
    },
  })
  const centeredDoc = new DOMParser().parseFromString(centeredResult.snapshots[0]!, 'text/html')
  const selectEl = centeredDoc.querySelector('select')
  const labelEl = centeredDoc.querySelector('label')
  expect(selectEl?.className).not.toContain(hashClassToken('inputPadLeft'))
  expect(selectEl?.className).not.toContain(hashClassToken('inputPadRight'))
  expect(labelEl?.className).not.toContain(hashClassToken('inputPadLeft'))
  expect(labelEl?.className).not.toContain(hashClassToken('inputPadRight'))
  expect(labelEl?.className).toContain(hashClassToken('textCenter'))

  const rightResult = await adapter.run('Select', {
    name: 'select align right',
    props: {
      id: 'plan-right',
      label: 'Plan',
      align: 'right',
      options: [{ value: 'free', label: 'Free' }],
      value: 'free',
    },
  })
  const rightDoc = new DOMParser().parseFromString(rightResult.snapshots[0]!, 'text/html')
  const rightSelect = rightDoc.querySelector('select')
  const rightLabel = rightDoc.querySelector('label')
  expect(rightSelect?.className).toContain(hashClassToken('inputPadRight'))
  expect(rightLabel?.className).toContain(hashClassToken('inputPadRight'))
  expect(rightLabel?.className).toContain(hashClassToken('textRight'))
})

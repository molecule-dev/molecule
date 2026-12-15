// @vitest-environment jsdom
import '@molecule/app-framework-conformance/ui/setup'
import { waitFor } from '@testing-library/dom'
import { expect, it } from 'vitest'
import { createApp, h } from 'vue'

import { buildServices, CallRecorder } from '@molecule/app-framework-conformance/ui'
import { moleculePlugin } from '@molecule/app-vue'

import {
  Accordion,
  Avatar,
  Button,
  ConfirmButton,
  ConfirmDialog,
  Dropdown,
  EmptyState,
  LanguagePicker,
  OptimisticToggleButton,
  PageHeader,
  PromptDialog,
  ResponsiveAppShell,
  ResponsiveAppShellTopBar,
  Table,
  Tabs,
  ThemeToggle,
  UserMenuPopover,
  UserMenuPopoverSignOut,
  UserMenuPopoverTrigger,
} from '../index.js'

it('renders composed children and merges custom classes', async () => {
  const services = buildServices(
    { name: 'composition', context: { auth: { status: 'authenticated', user: { id: '1' } } } },
    new CallRecorder(),
  )
  let unusedLabels = 0
  const UnusedLabel = () => {
    unusedLabels++
    return h('strong', 'Unused')
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const content = (name: string) => ({ className: name, children: h('em', name) })
  const app = createApp({
    render: () => [
      h(Accordion, content('accordion')),
      h(Avatar, { ...content('avatar'), name: 'Julie' }),
      h(ConfirmButton, { ...content('confirm'), label: 'Legacy', onConfirm: () => {} }),
      h(
        ConfirmButton,
        { className: 'empty-confirm', label: 'Use default', onConfirm: () => {} },
        () => [],
      ),
      h(EmptyState, content('empty')),
      h(EmptyState, { ...content('mixed'), title: 'No records' }),
      h(PageHeader, content('page')),
      h(PageHeader, { ...content('mixedPage'), title: 'Accounts' }),
      h(LanguagePicker, content('language')),
      h(OptimisticToggleButton, {
        ...content('optimistic'),
        value: false,
        activeLabel: 'Unfollow',
        inactiveLabel: 'Follow',
        commit: async (value) => value,
      }),
      ...['node-label', 'named-toggle'].map((name) =>
        h(
          OptimisticToggleButton,
          {
            className: name,
            value: false,
            activeLabel: h('strong', 'Unpin this item'),
            inactiveLabel: name === 'named-toggle' ? h(UnusedLabel) : h('strong', 'Pin this item'),
            commit: async (value) => value,
            'aria-label': name === 'named-toggle' ? 'Pin action' : undefined,
          },
          () => h('i', { 'aria-hidden': 'true' }),
        ),
      ),
      h(Table, { className: 'composed-table', children: h('em', 'table'), columns: [], data: [] }),
      h(Tabs, { ...content('tabs'), items: [] }),
      h(ThemeToggle, content('theme')),
      h(Dropdown, { ...content('dropdown'), trigger: 'Menu', open: true }),
      h(EmptyState, { className: 'legacy-empty', icon: 'Illustration' }),
      h(PageHeader, { className: 'legacy-page', actions: 'Export' }),
      h(ResponsiveAppShell, () =>
        h(ResponsiveAppShellTopBar, { ...content('topbar'), brand: 'Brand', actions: 'Actions' }),
      ),
      h(UserMenuPopover, () => [
        h(UserMenuPopoverTrigger, content('trigger')),
        h(UserMenuPopoverSignOut, content('signout')),
      ]),
      h(ConfirmDialog, {
        className: 'confirm-dialog',
        open: true,
        title: 'Confirm',
        description: 'Review',
        children: 'Extra',
        onConfirm: () => {},
        onClose: () => {},
      }),
      h(PromptDialog, {
        className: 'prompt-dialog',
        open: true,
        title: 'Edit',
        children: 'Extra',
        onSubmit: () => {},
        onClose: () => {},
      }),
      h(Button, { className: 'slot-first', children: 'prop' }, () => 'slot'),
    ],
  })
  app.use(moleculePlugin, services)
  app.mount(host)
  try {
    await waitFor(() =>
      expect(document.querySelector('.dropdown > em')?.textContent).toBe('dropdown'),
    )
    for (const name of [
      'accordion',
      'avatar',
      'confirm',
      'empty',
      'mixed',
      'page',
      'mixedPage',
      'language',
      'optimistic',
      'tabs',
      'theme',
      'topbar',
      'trigger',
      'signout',
    ]) {
      expect(document.querySelector(`.${name} > em`)?.textContent, name).toBe(name)
    }
    expect(host.querySelector('table.composed-table + em')?.textContent).toBe('table')
    expect(host.querySelector('.empty-confirm')?.textContent).toBe('Use default')
    expect(unusedLabels).toBe(0)
    expect(host.querySelector('.empty')?.children).toHaveLength(1)
    expect(host.querySelector('.page')?.children).toHaveLength(1)
    expect(host.querySelector('.mixed > h2')?.textContent).toBe('No records')
    expect(host.querySelector('.mixedPage h1')?.textContent).toBe('Accounts')
    expect(host.querySelector('.legacy-empty > h2')?.textContent).toBe('')
    expect(host.querySelector('.legacy-page > div > div > h1')?.textContent).toBe('')
    expect(host.querySelector('.topbar')?.textContent).toBe('BrandtopbarActions')
    expect(host.querySelector('.optimistic')?.getAttribute('aria-label')).toBe('Follow')
    const nodeToggle = host.querySelector<HTMLButtonElement>('.node-label')!
    const labelId = nodeToggle.getAttribute('aria-labelledby')
    expect(labelId).toBeTruthy()
    expect(document.getElementById(labelId!)?.textContent).toBe('Pin this item')
    nodeToggle.click()
    await waitFor(() =>
      expect(document.getElementById(labelId!)?.textContent).toBe('Unpin this item'),
    )
    expect(host.querySelector('.named-toggle')?.getAttribute('aria-label')).toBe('Pin action')
    expect(host.querySelector('.named-toggle')?.hasAttribute('aria-labelledby')).toBe(false)
    expect(host.querySelector('.confirm')?.textContent).toBe('confirm')
    expect(host.querySelector('.avatar')?.classList.length).toBeGreaterThan(1)
    for (const name of ['confirm-dialog', 'prompt-dialog']) {
      expect(document.querySelector(`[role="dialog"].${name}`)?.textContent).toContain('Extra')
    }
    expect(host.querySelector('.slot-first')?.textContent).toBe('slot')
    expect(host.querySelector('[children]')).toBeNull()
  } finally {
    app.unmount()
    host.remove()
    services.router.destroy?.()
  }
})

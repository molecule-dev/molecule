// @vitest-environment jsdom
import '@molecule/app-framework-conformance/ui/setup'
import { waitFor } from '@testing-library/dom'
import { render } from 'solid-js/web'
import { expect, it } from 'vitest'

import { buildServices, CallRecorder } from '@molecule/app-framework-conformance/ui'
import { MoleculeProvider } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import {
  Accordion,
  Avatar,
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
  Select,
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
    return <strong>Unused</strong>
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const dispose = render(
    () => (
      <MoleculeProvider {...services}>
        <Accordion className="accordion">
          <em>accordion</em>
        </Accordion>
        <Avatar className="avatar" name="Julie">
          <em>avatar</em>
        </Avatar>
        <ConfirmButton className="confirm" label="Legacy" onConfirm={() => {}}>
          <em>confirm</em>
        </ConfirmButton>
        <ConfirmButton className="empty-confirm" label="Use default" onConfirm={() => {}}>
          {[]}
        </ConfirmButton>
        <EmptyState className="empty">
          <em>empty</em>
        </EmptyState>
        <EmptyState className="mixed" title="No records">
          <em>mixed</em>
        </EmptyState>
        <PageHeader className="page">
          <em>page</em>
        </PageHeader>
        <PageHeader className="mixedPage" title="Accounts">
          <em>mixedPage</em>
        </PageHeader>
        <LanguagePicker className="language">
          <em>language</em>
        </LanguagePicker>
        <OptimisticToggleButton
          className="optimistic"
          value={false}
          activeLabel="Unfollow"
          inactiveLabel="Follow"
          commit={async (value) => value}
        >
          <em>optimistic</em>
        </OptimisticToggleButton>
        <OptimisticToggleButton
          className="node-label"
          value={false}
          activeLabel={<strong>Unpin this item</strong>}
          inactiveLabel={<strong>Pin this item</strong>}
          commit={async (value) => value}
        >
          <i aria-hidden="true" />
        </OptimisticToggleButton>
        <OptimisticToggleButton
          className="named-toggle"
          aria-label="Pin action"
          value={false}
          activeLabel={<UnusedLabel />}
          inactiveLabel={<UnusedLabel />}
          commit={async (value) => value}
        >
          <i aria-hidden="true" />
        </OptimisticToggleButton>
        <Table className="composed-table" columns={[]} data={[]}>
          <em>table</em>
        </Table>
        <Tabs className="tabs" items={[]}>
          <em>tabs</em>
        </Tabs>
        <ThemeToggle className="theme">
          <em>theme</em>
        </ThemeToggle>
        <Dropdown className="dropdown" trigger="Menu" open>
          <em>dropdown</em>
        </Dropdown>
        <EmptyState className="legacy-empty" icon="Illustration" />
        <PageHeader className="legacy-page" actions="Export" />
        <ResponsiveAppShell>
          <ResponsiveAppShellTopBar brand="Brand" actions="Actions" className="topbar">
            <em>topbar</em>
          </ResponsiveAppShellTopBar>
        </ResponsiveAppShell>
        <UserMenuPopover>
          <UserMenuPopoverTrigger className="trigger">
            <em>trigger</em>
          </UserMenuPopoverTrigger>
          <UserMenuPopoverSignOut className="signout">
            <em>signout</em>
          </UserMenuPopoverSignOut>
        </UserMenuPopover>
        <ConfirmDialog
          className="confirm-dialog"
          open
          title="Confirm"
          description="Review"
          onConfirm={() => {}}
          onClose={() => {}}
        >
          Extra
        </ConfirmDialog>
        <PromptDialog
          className="prompt-dialog"
          open
          title="Edit"
          onSubmit={() => {}}
          onClose={() => {}}
        >
          Extra
        </PromptDialog>
      </MoleculeProvider>
    ),
    host,
  )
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
  } finally {
    dispose()
    host.remove()
    services.router.destroy?.()
  }
})

it('keeps symmetric padding without inputPadRight/Left and centers the inside label when Select uses align="center"', () => {
  const services = buildServices(
    { name: 'select-align', context: { auth: { status: 'authenticated', user: { id: '1' } } } },
    new CallRecorder(),
  )
  const host = document.createElement('div')
  document.body.appendChild(host)
  const dispose = render(
    () => (
      <MoleculeProvider {...services}>
        <Select
          id="plan"
          label="Plan"
          align="center"
          options={[{ value: 'free', label: 'Free' }]}
          value="free"
        />
      </MoleculeProvider>
    ),
    host,
  )
  try {
    const cm = getClassMap()
    const selectEl = host.querySelector('select')
    const labelEl = host.querySelector('label')
    expect(selectEl?.className).not.toContain(cm.inputPadLeft)
    expect(selectEl?.className).not.toContain(cm.inputPadRight)
    expect(labelEl?.className).not.toContain(cm.inputPadLeft)
    expect(labelEl?.className).not.toContain(cm.inputPadRight)
    expect(labelEl?.className).toContain(cm.textCenter)
  } finally {
    dispose()
    host.remove()
    services.router.destroy?.()
  }
})

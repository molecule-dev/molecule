// @vitest-environment jsdom

import '@molecule/app-framework-conformance/ui/setup'
import { flushSync, mount, unmount } from 'svelte'
import { expect, it } from 'vitest'

import { createSvelteAdapter } from '@molecule/app-framework-conformance/adapters/svelte'
import {
  featureAppComposition,
  type FeatureCase,
} from '@molecule/app-framework-conformance/features'
import * as Binding from '@molecule/app-svelte'
import { getClassMap } from '@molecule/app-ui'

import * as Feature from '../index.js'
import { NotificationsSection } from '../notifications.js'

const adapter = createSvelteAdapter({
  binding: Binding,
  exports: { ...Feature, NotificationsSection },
})
const context = { auth: { status: 'authenticated', user: { id: 'user-1' } } } as const
const run = (component: string, testCase: FeatureCase) =>
  adapter.run(component, { context, ...testCase }, { app: featureAppComposition })
const parse = (snapshot: string | undefined) =>
  new DOMParser().parseFromString(snapshot ?? '', 'text/html')

it('composes children and classes in every settings section', async () => {
  const sections = [
    'AccountSection',
    'AppearanceSection',
    'AuthSection',
    'BillingSection',
    'DevicesSection',
    'LogOutDeleteSection',
    'NotificationsSection',
    'ThisDeviceSection',
    'TiersUpgradeSection',
  ]
  const { readable } = await run('SettingsContainer', {
    name: 'every built-in with custom content',
    callbacks: ['onClose'],
    props: { className: 'custom-container' },
    context: { ...context, areas: { native: { device: {}, push: {} } } },
    children: sections.map((component) => ({
      component,
      props:
        component === 'BillingSection'
          ? { upgradeTo: '/pricing', className: 'custom-section' }
          : { className: 'custom-section' },
      children: [{ tag: 'strong', attrs: { 'data-section': component }, children: ['Extra'] }],
    })),
  })

  const dom = parse(readable?.[0])
  const container = dom.querySelector('.custom-container')
  const cm = getClassMap()
  expect(container?.classList.contains(cm.sp('p', 6))).toBe(true)
  expect(container?.querySelectorAll('section.custom-section')).toHaveLength(sections.length)
  for (const component of sections) {
    const child = container?.querySelector(`[data-section="${component}"]`)
    const section = child?.closest('section.custom-section')
    expect(Boolean(section), component).toBe(true)
    expect(section?.lastElementChild?.contains(child ?? null), component).toBe(true)
  }
})

it('renders a custom settings section', async () => {
  const { readable } = await run('SettingsSection', {
    name: 'custom heading and description',
    props: {
      title: 'Preferences',
      headingId: 'preferences-heading',
      description: 'Choose a frequency.',
      className: 'custom-section',
      dataMolId: 'preferences',
    },
    children: [{ tag: 'strong', children: ['Weekly'] }],
  })
  const section = parse(readable?.[0]).querySelector('section[data-mol-id="preferences"]')
  const heading = section?.querySelector('h3')
  // The conformance serializer normalizes generated/explicit ids to `#idN`; check both the
  // linked reference here and the literal attribute value on a direct Svelte mount below.
  expect(heading).not.toBeNull()
  expect(heading?.getAttribute('id')).toBeTruthy()
  expect(section?.getAttribute('aria-labelledby')).toBe(heading!.getAttribute('id'))
  expect(section?.classList.contains('custom-section')).toBe(true)
  expect(section?.classList.contains(getClassMap().sp('mb', 4))).toBe(false)
  expect(heading?.textContent?.trim()).toBe('Preferences')
  expect(section?.querySelector('p')?.textContent?.trim()).toBe('Choose a frequency.')
  expect(section?.lastElementChild?.matches('strong')).toBe(true)

  const target = document.createElement('div')
  document.body.appendChild(target)
  const mountedSection = mount(Feature.SettingsSection, {
    target,
    props: {
      title: 'Preferences',
      headingId: 'preferences-heading',
      description: 'Choose a frequency.',
      className: 'custom-section',
      dataMolId: 'preferences',
    },
  })
  try {
    flushSync()
    const liveSection = target.querySelector('section[data-mol-id="preferences"]')
    const liveHeading = liveSection?.querySelector('h3')
    expect(liveHeading?.getAttribute('id')).toBe('preferences-heading')
    expect(liveSection?.getAttribute('aria-labelledby')).toBe('preferences-heading')
    expect(liveSection?.classList.contains('custom-section')).toBe(true)
    expect(liveSection?.classList.contains(getClassMap().sp('mb', 4))).toBe(false)
  } finally {
    await unmount(mountedSection)
    target.remove()
  }

  const bare = await run('SettingsSection', {
    name: 'custom content by itself',
    props: { headingId: 'orphan-heading' },
    children: [{ tag: 'strong', children: ['Weekly'] }],
  })
  const bareSection = parse(bare.readable?.[0]).querySelector('section')
  expect(bareSection?.hasAttribute('data-mol-id')).toBe(false)
  expect(bareSection?.hasAttribute('aria-labelledby')).toBe(false)
  expect(bareSection?.classList.contains(getClassMap().sp('mb', 4))).toBe(false)
  expect(bareSection?.children).toHaveLength(1)
  expect(bareSection?.firstElementChild?.matches('strong')).toBe(true)
})

it('can hide the built-in name and email fields', async () => {
  for (const props of [
    { showName: false, showEmail: true },
    { showName: true, showEmail: false },
    { showName: false, showEmail: false },
  ]) {
    const { readable } = await run('AccountSection', {
      name: 'independent field visibility',
      props,
      children: [{ tag: 'strong', attrs: { 'data-custom-field': 'true' } }],
    })
    const section = parse(readable?.[0]).querySelector('section')
    expect(Boolean(section?.querySelector('input[name="name"]'))).toBe(props.showName)
    expect(Boolean(section?.querySelector('input[name="email"]'))).toBe(props.showEmail)
    expect(section?.lastElementChild?.hasAttribute('data-custom-field')).toBe(true)
  }

  const { calls } = await run('AccountSection', {
    name: 'a hidden invalid email draft does not block saving a name',
    interactions: [
      { type: 'input', selector: '#settings-email', value: 'invalid' },
      { type: 'props', props: { showEmail: false } },
      { type: 'focus', selector: '#settings-name' },
      { type: 'input', selector: '#settings-name', value: 'Edited name' },
      { type: 'blur', selector: '#settings-name' },
    ],
  })
  expect(calls.filter(({ name }) => name === 'auth.updateProfile')).toEqual([
    { name: 'auth.updateProfile', args: [{ name: 'Edited name' }] },
  ])
})

it('requires a password for two-factor changes and shows recovery codes', async () => {
  const url = '/api/users/user-1/verify-two-factor'
  const body = { success: true, recoveryCodes: ['example-one', 'example-two'] }
  const form = '[role="dialog"] form'
  const password = '[data-mol-id="two-factor-password"]'
  const { readable, calls } = await run('AuthSection', {
    name: 'protected enrollment, recovery and disable',
    props: { requirePasswordForTwoFactorSetup: false, requirePasswordForTwoFactor: true },
    callbacks: ['onTwoFactorEnabled'],
    context: {
      ...context,
      http: [
        { method: 'GET', url: '/api/users/me', data: { twoFactorEnabled: false } },
        { method: 'POST', url, data: { secret: 'example-secret' } },
        { method: 'POST', url, data: body },
        { method: 'POST', url, data: { success: true } },
      ],
    },
    interactions: [
      { type: 'click', selector: '[data-mol-id="two-factor-enable"]' },
      { type: 'input', selector: '#tf-token', value: '123456' },
      { type: 'submit', selector: form },
      { type: 'input', selector: '#tf-password', value: 'example-password' },
      { type: 'submit', selector: form },
      { type: 'click', selector: '[data-mol-id="two-factor-recovery-done"]' },
      { type: 'click', selector: '[data-mol-id="two-factor-disable"]' },
      { type: 'input', selector: '#tf-token', value: '567890' },
      { type: 'submit', selector: form },
      { type: 'input', selector: '#tf-password', value: 'example-password' },
      { type: 'submit', selector: form },
    ],
  })

  expect(parse(readable?.[1]).querySelector<HTMLInputElement>(password)?.required).toBe(true)
  const recovery = parse(readable?.[5]).querySelector('[role="dialog"]')
  expect(
    Array.from(recovery?.querySelectorAll('ul li') ?? [], (li) => li.textContent?.trim()),
  ).toEqual(body.recoveryCodes)
  expect(recovery?.querySelector('form')).toBeNull()
  expect(readable?.[6]).not.toContain('example-one')
  expect(parse(readable?.[7]).querySelector<HTMLInputElement>(password)?.value).toBe('')
  expect(calls.filter(({ name }) => name === 'http.post')).toEqual([
    { name: 'http.post', args: [{ url, data: { action: 'setup' } }] },
    {
      name: 'http.post',
      args: [{ url, data: { action: 'enable', token: '123456', password: 'example-password' } }],
    },
    {
      name: 'http.post',
      args: [{ url, data: { action: 'disable', token: '567890', password: 'example-password' } }],
    },
  ])
  expect(calls.filter(({ name }) => name === 'onTwoFactorEnabled')).toEqual([
    { name: 'onTwoFactorEnabled', args: [body] },
  ])
})

it('awaits the sign-out hooks in order', async () => {
  const before = 'onBeforeLogout'
  const after = 'onAfterLogout'
  const selector = '[data-mol-id="user-menu-logout"]'
  const { readable, calls } = await run('SettingsContainer', {
    name: 'rejected sign-out can retry',
    callbacks: ['onClose'],
    callbackResults: { [before]: { defer: true } },
    children: [
      {
        component: 'LogOutDeleteSection',
        props: { [before]: { $callback: before }, [after]: { $callback: after } },
      },
    ],
    interactions: [
      { type: 'click', selector },
      { type: 'settle', callback: before, error: 'Do not sign out' },
      { type: 'click', selector },
      { type: 'settle', callback: before },
    ],
  })
  expect(readable?.[2]).toContain('Failed to sign out.')
  expect(readable?.[3]).toContain('@route /')
  expect(readable?.[3]).not.toContain('@route /login')
  expect(readable?.[4]).toContain('@route /login')
  expect(
    calls
      .map(({ name }) => name)
      .filter((name) => [before, after, 'auth.logout', 'onClose'].includes(name)),
  ).toEqual([before, before, 'auth.logout', after, 'onClose'])
})

it('awaits the delete hook and sends the required two-factor code', async () => {
  const before = 'onBeforeDelete'
  const code = '#delete-two-factor-code'
  const form = '[role="dialog"] form'
  const trigger = '[data-mol-id="user-menu-delete-account"]'
  const { readable, calls } = await run('SettingsContainer', {
    name: 'rejected and dismissed deletions can retry with a code',
    callbacks: ['onClose'],
    callbackResults: { [before]: { defer: true } },
    children: [
      {
        component: 'LogOutDeleteSection',
        props: { requireTwoFactorOnDelete: true, [before]: { $callback: before } },
      },
    ],
    context: { ...context, http: [{ method: 'DELETE', url: '/api/users/user-1', data: {} }] },
    interactions: [
      { type: 'click', selector: trigger },
      { type: 'input', selector: '#delete-pw', value: 'example-password' },
      { type: 'input', selector: code, value: '  ' },
      { type: 'submit', selector: form },
      { type: 'input', selector: code, value: ' 123456 ' },
      { type: 'submit', selector: form },
      { type: 'settle', callback: before, error: 'Do not delete' },
      { type: 'submit', selector: form },
      { type: 'click', selector: '[data-mol-id="modal-close"]' },
      { type: 'click', selector: trigger },
      { type: 'input', selector: code, value: ' 654321 ' },
      { type: 'submit', selector: form },
      { type: 'settle', callback: before },
      { type: 'settle', callback: before },
    ],
  })
  const input = parse(readable?.[1]).querySelector<HTMLInputElement>(
    '[data-mol-id="delete-two-factor-code"]',
  )
  expect(input?.required).toBe(true)
  expect(input?.autocomplete).toBe('one-time-code')
  expect(readable?.[7]).toContain('Failed to delete account.')
  expect(readable?.[9]).not.toContain('role="dialog"')
  expect(readable?.[13]).not.toContain('@route /login')
  expect(
    parse(readable?.[13]).querySelector<HTMLButtonElement>(`${form} button[type="submit"]`)
      ?.disabled,
  ).toBe(true)
  expect(readable?.[14]).toContain('@route /login')
  expect(
    calls.filter(({ name }) => [before, 'http.delete', 'auth.logout', 'onClose'].includes(name)),
  ).toEqual([
    { name: before, args: [] },
    { name: before, args: [] },
    { name: before, args: [] },
    {
      name: 'http.delete',
      args: [
        {
          url: '/api/users/user-1',
          data: { password: 'example-password', twoFactorCode: '654321' },
        },
      ],
    },
    { name: 'auth.logout', args: [] },
    { name: 'onClose', args: [] },
  ])
})

it('notifies after a successful push toggle', async () => {
  const selector = '[data-mol-id="settings-push-toggle"]'
  const deviceRows = (hasPushSubscription: boolean) => ({
    method: 'GET' as const,
    url: '/api/devices',
    data: [{ id: 'device-1', isCurrent: true, hasPushSubscription }],
  })
  const patch = { method: 'PATCH' as const, url: '/api/devices/device-1', data: {} }
  const { calls } = await run('NotificationsSection', {
    name: 'successful toggles and a failed clear',
    callbacks: ['onToggle'],
    context: {
      ...context,
      areas: {
        native: {
          push: { token: { value: '{"endpoint":"https://push.example.test"}', platform: 'web' } },
        },
      },
      http: [
        deviceRows(true),
        deviceRows(true),
        patch,
        { method: 'GET', url: '/api/devices/push/public-key', data: { publicKey: 'example-key' } },
        deviceRows(false),
        patch,
        deviceRows(true),
        { ...patch, status: 500 },
      ],
    },
    interactions: [
      { type: 'click', selector },
      { type: 'click', selector },
      { type: 'click', selector },
    ],
  })
  expect(calls.filter(({ name }) => name === 'onToggle').map(({ args }) => args)).toEqual([
    [false],
    [true],
  ])
  expect(
    calls.filter(({ name }) => ['http.patch', 'onToggle'].includes(name)).map(({ name }) => name),
  ).toEqual(['http.patch', 'onToggle', 'http.patch', 'onToggle', 'http.patch'])
})

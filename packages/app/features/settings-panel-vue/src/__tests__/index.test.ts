/**
 * Unit tests for `@molecule/app-settings-panel-vue` — a port of
 * `@molecule/app-settings-panel-react/src/__tests__/index.test.ts`: the same
 * export-surface assertions for the Vue package.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import * as panel from '../index.js'
import * as notifications from '../notifications.js'

describe('@molecule/app-settings-panel-vue', () => {
  it('exports container + core section sub-components without push exports on the root entry', () => {
    const expected = [
      'SettingsContainer',
      'AccountSection',
      'AuthSection',
      'BillingSection',
      'DevicesSection',
      'ThisDeviceSection',
      'LogOutDeleteSection',
    ]
    for (const name of expected) {
      expect(panel[name as keyof typeof panel], name).toBeTruthy()
    }
    expect(panel).not.toHaveProperty('NotificationsSection')
    expect(panel).not.toHaveProperty('enablePushOnCurrentDevice')
  })

  it('exports useSettingsPanelContext for sections that need onClose', () => {
    expect(typeof panel.useSettingsPanelContext).toBe('function')
  })

  it('exports SettingsPanelContext on root and push notification exports on ./notifications', () => {
    expect(panel.SettingsPanelContext).toBeDefined()
    expect(notifications.NotificationsSection).toBeTruthy()
    for (const name of [
      'disablePushOnCurrentDevice',
      'enablePushOnCurrentDevice',
      'findCurrentDevice',
      'readCurrentDevicePushEnabled',
      'subscriptionFromToken',
    ]) {
      expect(notifications, name).toHaveProperty(name, expect.any(Function))
    }
  })
})

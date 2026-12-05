// @vitest-environment jsdom
// The barrel imports the section components, which import the Solid UI
// package — its module graph needs a DOM at import time.

import { describe, expect, it } from 'vitest'

import * as panel from '../index.js'
import * as notifications from '../notifications.js'

describe('@molecule/app-settings-panel-solid', () => {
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
      expect(typeof (panel as Record<string, unknown>)[name], name).toBe('function')
    }
    expect(panel).not.toHaveProperty('NotificationsSection')
    expect(panel).not.toHaveProperty('enablePushOnCurrentDevice')
  })

  it('exports useSettingsPanelContext for sections that need onClose', () => {
    expect(typeof panel.useSettingsPanelContext).toBe('function')
  })

  it('exports SettingsPanelContext on root and push notification exports on ./notifications', () => {
    expect(panel.SettingsPanelContext).toBeDefined()
    expect(typeof notifications.NotificationsSection).toBe('function')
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

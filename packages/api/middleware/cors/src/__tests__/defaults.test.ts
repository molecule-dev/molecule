import { describe, expect, it } from 'vitest'

import { CAPACITOR_ORIGINS, createDefaultCorsOptions } from '../defaults.js'

describe('createDefaultCorsOptions mobile origins', () => {
  it('exports CAPACITOR_ORIGINS with iOS, Android, and Electron WebView origins', () => {
    expect(CAPACITOR_ORIGINS).toEqual([
      'capacitor://localhost',
      'https://localhost',
      'capacitor-electron://-',
    ])
  })

  it('does not include https://localhost in production unless CAPACITOR_ANDROID is opted in', () => {
    const opts = createDefaultCorsOptions({ NODE_ENV: 'production' })
    expect(opts.origin).toContain('capacitor://localhost')
    expect(opts.origin).not.toContain('https://localhost')
  })

  it('includes https://localhost in production when CAPACITOR_ANDROID=true', () => {
    const opts = createDefaultCorsOptions({
      NODE_ENV: 'production',
      CAPACITOR_ANDROID: 'true',
    })
    expect(opts.origin).toContain('capacitor://localhost')
    expect(opts.origin).toContain('https://localhost')
  })

  it('uses CAPACITOR_ANDROID_HOSTNAME when provided alongside CAPACITOR_ANDROID=true', () => {
    const opts = createDefaultCorsOptions({
      NODE_ENV: 'production',
      CAPACITOR_ANDROID: 'true',
      CAPACITOR_ANDROID_HOSTNAME: 'app.tricepmail.local',
    })
    expect(opts.origin).toContain('https://app.tricepmail.local')
    expect(opts.origin).not.toContain('https://localhost')
  })
})

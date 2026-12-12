import { describe, expect, it } from 'vitest'

import { generateWorkflow } from '../generator.js'
import { commonSteps, workflows } from '../workflows/index.js'

describe('workflows.mobileRelease', () => {
  it('generates both Android (ubuntu-latest, JDK 21, Gradle AAB, Fastlane) and iOS (macos-15, Fastlane) jobs by default', () => {
    const config = workflows.mobileRelease()
    expect(config.name).toBe('Mobile Release')
    expect(config.on.push?.tags).toEqual(['mobile-v*'])
    expect(config.on.workflow_dispatch?.inputs?.platform?.options).toEqual([
      'all',
      'android',
      'ios',
    ])
    expect(config.jobs.android['runs-on']).toBe('ubuntu-latest')
    expect(config.jobs.ios['runs-on']).toBe('macos-15')

    const yaml = generateWorkflow(config)
    expect(yaml).toContain('android-actions/setup-android@v3')
    expect(yaml).toContain('./gradlew bundleRelease')
    expect(yaml).toContain('android.injected.signing.store.file')
    expect(yaml).toContain('chmod 600 android/release.keystore')
    expect(yaml).toContain('PLAY_SERVICE_ACCOUNT_JSON_PATH: play-service-account.json')
    expect(yaml).toContain('npx cap sync android')
    expect(yaml).toContain('npx cap sync ios')
    expect(yaml).toContain('fastlane android deploy')
    expect(yaml).toContain('fastlane ios beta')
    expect(yaml).toContain('VITE_API_URL')
    expect(yaml).toContain('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON')
    expect(yaml).toContain('APP_STORE_CONNECT_API_KEY_ID')
    // Version-like strings remain quoted in YAML so '3.3' does not parse as a float.
    expect(yaml).toContain("'ruby-version': '3.3'")
    expect(yaml).toContain("'java-version': '21'")
  })

  it('supports platform filtering, single-package appDir=".", and custom tracks', () => {
    const androidOnly = workflows.mobileRelease({
      appDir: '.',
      platforms: ['android'],
      androidTrack: 'production',
      tagPattern: 'v*',
    })
    expect(Object.keys(androidOnly.jobs)).toEqual(['android'])
    expect(androidOnly.on.push?.tags).toEqual(['v*'])
    const yaml = generateWorkflow(androidOnly)
    expect(yaml).toContain('default: production')
    expect(yaml).toContain("'working-directory': android")
    expect(yaml).not.toContain("'working-directory': app")
  })

  it('exposes setupJava and setupRuby commonSteps', () => {
    expect(commonSteps.setupJava('21').uses).toBe('actions/setup-java@v4')
    expect(commonSteps.setupRuby('3.3').uses).toBe('ruby/setup-ruby@v1')
  })
})

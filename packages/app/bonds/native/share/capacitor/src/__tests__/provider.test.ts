/**
 * Tests for `@molecule/app-share-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorShareProvider } from '../provider.js'
import type { CapacitorSharePlugin } from '../types.js'

describe('@molecule/app-share-capacitor', () => {
  it('shares text, URLs, and file paths via Capacitor Share and handles cancellation cleanly', async () => {
    const plugin: CapacitorSharePlugin = {
      canShare: vi.fn().mockResolvedValue({ value: true }),
      share: vi.fn().mockResolvedValue({ activityType: 'com.apple.UIKit.activity.Mail' }),
    }

    const share = createCapacitorShareProvider({ plugin })

    expect(await share.canShare()).toBe(true)
    expect(await share.canShareContent({ url: 'https://tricepmail.com' })).toBe(true)
    expect(await share.canShareContent({})).toBe(false)

    const res = await share.shareFiles(
      [{ path: 'file:///tmp/invoice.pdf', mimeType: 'application/pdf' }],
      { title: 'Invoice', dialogTitle: 'Share invoice' },
    )
    expect(res).toEqual({
      completed: true,
      activityType: 'com.apple.UIKit.activity.Mail',
    })
    expect(plugin.share).toHaveBeenCalledWith({
      title: 'Invoice',
      text: undefined,
      url: undefined,
      files: ['file:///tmp/invoice.pdf'],
      dialogTitle: 'Share invoice',
    })

    vi.mocked(plugin.share).mockRejectedValueOnce(new Error('Share canceled'))
    expect(await share.shareUrl('https://tricepmail.com')).toEqual({ completed: false })

    expect(await share.getCapabilities()).toEqual({
      supported: true,
      fileSharing: true,
      multipleFiles: true,
    })
  })
})

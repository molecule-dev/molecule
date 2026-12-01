import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

import express from 'express'
import { describe, expect, it, vi } from 'vitest'

import { createFirmwareRouter } from '../routes.js'

const { shouldLimit } = vi.hoisted(() => ({ shouldLimit: vi.fn() }))

vi.mock('@molecule/api-resource', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  rateLimitResourceRoute:
    (scope: string): express.RequestHandler =>
    (_req, res, next) => {
      if (shouldLimit(scope)) {
        res.sendStatus(429)
        return
      }
      next()
    },
}))

describe('firmware device status route', () => {
  it('limits requests before running token verification', async () => {
    shouldLimit.mockReturnValueOnce(true).mockReturnValueOnce(false)
    const requireDeviceToken = vi.fn<express.RequestHandler>((_req, res) => {
      res.sendStatus(401)
    })
    const app = express()
    app.use(createFirmwareRouter({ requireDeviceToken }))
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}/rollouts/rollout/devices/device/status`
      const throttled = await fetch(url, { method: 'POST' })
      await throttled.text()
      expect(throttled.status).toBe(429)
      expect(shouldLimit).toHaveBeenCalledWith('firmware:device-status')
      expect(requireDeviceToken).not.toHaveBeenCalled()

      const rejected = await fetch(url, { method: 'POST' })
      await rejected.text()
      expect(rejected.status).toBe(401)
      expect(requireDeviceToken).toHaveBeenCalledTimes(1)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })
})

import { pathToFileURL } from 'node:url'

const { createLogger } = await import(pathToFileURL(process.argv[2]).href)
const destination = new URL(process.argv[3])
if (destination.hostname !== '127.0.0.1') throw new Error('Expected a loopback receiver')
const logger = createLogger({
  transports: [
    {
      type: 'http',
      options: {
        host: destination.hostname,
        port: Number(destination.port),
        path: destination.pathname,
        auth: { bearer: 'rust-winston-fixture' },
        ...(process.argv[4] === 'batch' && { batch: true, batchCount: 2, batchInterval: 1000 }),
      },
    },
  ],
})
logger.info('rust-delivered', { fixture: 'rust-local' })
logger.warn('rust-warned', { fixture: 'rust-local' })

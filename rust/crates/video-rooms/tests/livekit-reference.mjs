import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [modulePath, roomName, expiresAt] = process.argv.slice(2)
if (!/^rust-livekit-[a-f0-9]{32}$/.test(roomName)) process.exit(2)

let stage = 'loading'
try {
  const { createProvider } = await import(pathToFileURL(modulePath))
  const { TokenVerifier } = createRequire(modulePath)('livekit-server-sdk')
  const provider = createProvider()
  stage = 'room'
  const room = await provider.getRoom(roomName)
  stage = 'recordings'
  const recordings = await provider.listRecordings(roomName)
  stage = 'token'
  const token = await provider.createMeetingToken(roomName, {
    userName: 'Rust LiveKit fixture',
    isOwner: false,
    expiresAt: new Date(expiresAt),
  })
  const verifier = new TokenVerifier(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET)
  const { video, sub, exp } = await verifier.verify(token)
  process.stdout.write(
    JSON.stringify({
      roomMatches: room?.name === roomName,
      secureJoin: room?.url.startsWith('wss://') ?? false,
      maxParticipants: room?.maxParticipants ?? null,
      recording: room?.recording ?? null,
      recordingCount: recordings.length,
      grant: {
        scoped: video.room === roomName,
        join: video.roomJoin,
        publish: video.canPublish,
        subscribe: video.canSubscribe,
        admin: video.roomAdmin ?? false,
        identityMatches: sub === 'Rust LiveKit fixture',
        expiresOnTime: Math.abs(exp - Math.floor(Date.parse(expiresAt) / 1000)) <= 2,
      },
    }),
  )
} catch {
  process.stdout.write(JSON.stringify({ stage }))
  process.exitCode = 1
}

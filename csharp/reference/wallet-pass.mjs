import { text as readStdin } from 'node:stream/consumers'
import {
  createApplePass,
  createApplePassHandler,
  createGoogleWalletJwt,
  createGoogleWalletPassHandler,
  PKPASS_CONTENT_TYPE,
} from '@molecule/api-wallet-pass'
const input = JSON.parse(await readStdin(process.stdin))
const pkpass = await createApplePass(input.passData, input.certificates, {
  'icon.png': Buffer.from(input.iconBase64, 'base64'),
})

let badAssetError = null
try {
  await createApplePass(input.passData, input.certificates, {
    '../evil.png': Buffer.from([1, 2, 3]),
  })
} catch (err) {
  badAssetError = err.message
}

const ticketJwt = createGoogleWalletJwt(
  input.passClass,
  input.passObject,
  input.serviceAccount,
  ['https://app.example.com'],
  'eventTicket',
)
const couponJwt = createGoogleWalletJwt(
  input.passClass,
  input.passObject,
  input.serviceAccount,
  undefined,
  'coupon',
)

const captureRes = () => {
  const out = { status: null, headers: {}, json: null, bufferLen: null, redirect: null }
  return {
    out,
    res: {
      setHeader(k, v) {
        out.headers[k] = v
      },
      setStatus(s) {
        out.status = s
      },
      sendBuffer(b) {
        out.bufferLen = b.byteLength
      },
      sendJson(j) {
        out.json = j
      },
      redirect(u) {
        out.redirect = u
      },
    },
  }
}

const appleHandler = createApplePassHandler({
  resolve: async (id) =>
    id === 'ticket-1'
      ? {
          passData: input.passData,
          certificates: input.certificates,
          assets: { 'icon.png': Buffer.from(input.iconBase64, 'base64') },
        }
      : undefined,
})
const aOk = captureRes()
await appleHandler({ params: { passId: 'ticket-1' } }, aOk.res)
const aMissing = captureRes()
await appleHandler({ params: { passId: 'missing' } }, aMissing.res)
const aBad = captureRes()
await appleHandler({ params: { passId: '' } }, aBad.res)

const googleHandler = createGoogleWalletPassHandler({
  resolve: async (id) =>
    id === 'ticket-1'
      ? {
          passClass: input.passClass,
          passObject: input.passObject,
          serviceAccount: input.serviceAccount,
          passType: 'coupon',
        }
      : undefined,
  saveUrlPrefix: 'https://pay.google.com/gp/v/save/',
})
const gOk = captureRes()
await googleHandler({ params: { passId: 'ticket-1' } }, gOk.res)
const gMissing = captureRes()
await googleHandler({ params: { passId: 'missing' } }, gMissing.res)

process.stdout.write(
  JSON.stringify({
    contentType: PKPASS_CONTENT_TYPE,
    pkpassBase64: pkpass.toString('base64'),
    badAssetError,
    ticketJwt,
    couponJwt,
    appleHandler: { ok: aOk.out, missing: aMissing.out, bad: aBad.out },
    googleHandler: { ok: gOk.out, missing: gMissing.out },
  }),
)

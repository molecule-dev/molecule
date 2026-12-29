/**
 * Passkey (WebAuthn) registration and sign-in core interface for molecule.dev.
 *
 * Defines the server half of passkeys: YOUR API issues a one-time challenge
 * plus browser options, the browser runs `navigator.credentials.create()` /
 * `.get()`, and the API verifies the signed response. Bond a concrete
 * provider such as `@molecule/api-passkeys-webauthn` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   generateRegistrationOptions,
 *   setProvider,
 *   verifyRegistration,
 * } from '@molecule/api-passkeys'
 * import { getRpConfig, provider } from '@molecule/api-passkeys-webauthn'
 *
 * setProvider(provider)
 *
 * const { rpId, rpName, expectedOrigins } = getRpConfig()
 * const { challenge, options } = await generateRegistrationOptions({
 *   rpId,
 *   rpName,
 *   userId: 'user-1',
 *   userName: 'ada@example.com',
 * })
 * // Send `options` to navigator.credentials.create() and verify the returned response:
 * export async function finishRegistration(
 *   clientResponse: Parameters<typeof verifyRegistration>[0]['response'],
 * ) {
 *   const result = await verifyRegistration({
 *     response: clientResponse,
 *     expectedChallenge: challenge,
 *     expectedOrigin: expectedOrigins,
 *     expectedRpId: rpId,
 *   })
 *   return result.verified ? result.credential?.id : null
 * }
 * console.log(options)
 * ```
 *
 * @example
 * ```typescript
 * // Full registration + sign-in Express router:
 * import { Router } from 'express'
 * import {
 *   generateAuthenticationOptions,
 *   generateRegistrationOptions,
 *   setProvider,
 *   verifyAuthentication,
 *   verifyRegistration,
 * } from '@molecule/api-passkeys'
 * import { getRpConfig, provider } from '@molecule/api-passkeys-webauthn'
 *
 * setProvider(provider) // once, at startup
 * const router = Router()
 * // `store` = YOUR server-side persistence (challenges keyed by session, passkeys keyed by
 * // credential id with a UNIQUE constraint). `req.user` = the signed-in user.
 *
 * // 1. Register: a signed-in user adds a passkey.
 * router.post('/passkeys/register/options', async (req, res) => {
 *   const { rpId, rpName } = getRpConfig() // server config, never from the request
 *   const existing = await store.listPasskeys(req.user.id)
 *   const { challenge, options } = await generateRegistrationOptions({
 *     rpId,
 *     rpName,
 *     userId: req.user.id,
 *     userName: req.user.email,
 *     excludeCredentialIds: existing.map((p) => p.id),
 *   })
 *   await store.saveChallenge(req.sessionID, challenge)
 *   res.json(options)
 * })
 *
 * router.post('/passkeys/register/verify', async (req, res) => {
 *   const { rpId, expectedOrigins } = getRpConfig()
 *   const expectedChallenge = await store.takeChallenge(req.sessionID) // read AND delete
 *   if (!expectedChallenge) return res.status(400).json({ error: 'Start again.' })
 *   const result = await verifyRegistration({
 *     response: req.body,
 *     expectedChallenge,
 *     expectedOrigin: expectedOrigins,
 *     expectedRpId: rpId,
 *   })
 *   if (!result.verified || !result.credential) {
 *     return res.status(400).json({ error: 'Could not add the passkey. Please try again.' })
 *   }
 *   await store.insertPasskey(req.user.id, result.credential) // all fields, unchanged
 *   res.json({ verified: true })
 * })
 *
 * // 2. Sign in: no username needed when allowCredentialIds is omitted.
 * router.post('/passkeys/login/options', async (req, res) => {
 *   const { challenge, options } = await generateAuthenticationOptions({ rpId: getRpConfig().rpId })
 *   await store.saveChallenge(req.sessionID, challenge)
 *   res.json(options)
 * })
 *
 * router.post('/passkeys/login/verify', async (req, res) => {
 *   const { rpId, expectedOrigins } = getRpConfig()
 *   const expectedChallenge = await store.takeChallenge(req.sessionID)
 *   const passkey = await store.findPasskeyById(String(req.body?.id ?? ''))
 *   if (!expectedChallenge || !passkey) {
 *     return res.status(400).json({ error: 'That passkey did not work. Please try again.' })
 *   }
 *   const result = await verifyAuthentication({
 *     response: req.body,
 *     credential: passkey.credential,
 *     expectedChallenge,
 *     expectedOrigin: expectedOrigins,
 *     expectedRpId: rpId,
 *   })
 *   if (!result.verified) {
 *     return res.status(400).json({ error: 'That passkey did not work. Please try again.' })
 *   }
 *   await store.updateCounter(passkey.credential.id, result.newCounter)
 *   await signIn(req, passkey.userId) // the OWNER of the stored record — never userHandle
 *   res.json({ verified: true })
 * })
 * ```
 *
 * @example
 * ```typescript
 * // Browser side (any framework): JSON in, JSON out — no base64 code of your own.
 * const options = await (await fetch('/api/passkeys/register/options', { method: 'POST' })).json()
 * const credential = await navigator.credentials.create({
 *   publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
 * })
 * await fetch('/api/passkeys/register/verify', {
 *   method: 'POST',
 *   headers: { 'Content-Type': 'application/json' },
 *   body: JSON.stringify((credential as PublicKeyCredential).toJSON()),
 * })
 * // Sign-in is the same with parseRequestOptionsFromJSON() and navigator.credentials.get().
 * ```
 *
 * @remarks
 * - **Verification is SERVER-SIDE only.** The browser finishing the ceremony
 *   proves nothing; only `verifyRegistration()` / `verifyAuthentication()`
 *   in YOUR API do. Store a credential, or sign someone in, only when the
 *   result says `verified: true`.
 * - **Challenges are one-time server state.** Store the `challenge` a
 *   `generate*Options()` call returns on the server (session, or a row keyed
 *   by a pending-login id), pass it back as `expectedChallenge`, and delete it
 *   before verifying so it can never be used twice. Never accept a challenge,
 *   origin or rpId from the request body or headers.
 * - **Relying-party settings come from configuration.** `rpId` is the bare
 *   domain (`example.com`, `localhost`) and must never change after users
 *   register; `expectedOrigin` is every origin the app's pages are served from
 *   (`https://app.example.com`, `http://localhost:3000`). A wrong value fails
 *   every ceremony, so read them from one place (the bond's `getRpConfig()`).
 * - **A bad response resolves, a server fault throws.** A wrong challenge,
 *   origin, rpId or signature, a replayed counter or malformed data resolves
 *   `{ verified: false, reason }` — answer 400 with a plain "please try
 *   again" and log `reason`. The functions THROW only when no provider is
 *   bonded, the expected values cannot be right, or a stored credential
 *   record is unusable. Never turn a thrown error into a pass.
 * - **Store the whole credential record and keep its counter current.**
 *   Persist every field of `result.credential` with the user id, give `id` a
 *   UNIQUE constraint across all users, and overwrite `counter` with
 *   `newCounter` after each sign-in — the provider rejects a counter that did
 *   not increase (a cloned authenticator).
 * - **The signed-in account is the owner of the stored record.** Look the
 *   record up by `response.id`; `response.response.userHandle` is only a
 *   client-supplied hint.
 * - Passkeys only work in a secure context: `https://` or
 *   `http://localhost`. The browser refuses any other origin before your API
 *   is called.
 *
 * @e2e
 * Integration checklist — drive the app's REAL UI as the user would, with a
 * virtual authenticator attached to the browser (Chrome DevTools Protocol
 * `WebAuthn.enable` + `WebAuthn.addVirtualAuthenticator` with
 * `{ protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
 * hasUserVerification: true, isUserVerified: true }`), and check every box
 * off one by one. A box you can't check is an integration bug to fix — not a
 * skip:
 * - [ ] Sign up + log in with the existing auth screens still works — do this
 *   FIRST.
 * - [ ] Signed in, "Add a passkey" in settings completes and the passkey
 *   appears in the list. An error here means the options or verify route,
 *   the stored challenge, or the configured origin/rpId is wrong.
 * - [ ] Log out → "Sign in with a passkey" signs back in to the SAME account
 *   without a password.
 * - [ ] Remove the passkey's credential from the virtual authenticator (or
 *   attach a fresh one) → passkey sign-in fails with a plain error and the
 *   user stays signed out.
 * - [ ] Delete the passkey in settings → it disappears, and signing in with
 *   it fails.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'

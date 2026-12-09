/**
 * Sendmail nodemailer transport configuration.
 *
 * @module
 */

import { callbackify } from 'node:util'

import nodemailer, { type SendMailOptions, type SendmailSentMessageInfo } from 'nodemailer'
import type { SendMailCallback } from 'nodemailer/lib/mailer'

import { trackBondFailure } from '@molecule/api-analytics'

/**
 * The underlying nodemailer transport.
 *
 * The sendmail binary path defaults to `/usr/sbin/sendmail` and can be
 * overridden with the `SENDMAIL_PATH` environment variable (e.g.
 * `/usr/lib/sendmail`, or an msmtp/mhsendmail shim in containers and tests).
 * The path is read once at module load; if the binary is missing, sends fail
 * with a `spawn ... ENOENT` error at send time — install sendmail or point
 * `SENDMAIL_PATH` at a compatible binary.
 *
 * @see https://www.npmjs.com/package/nodemailer
 */
const mailer = nodemailer.createTransport({
  sendmail: true,
  newline: `unix`,
  path: process.env.SENDMAIL_PATH || `/usr/sbin/sendmail`,
  disableFileAccess: true,
  disableUrlAccess: true,
})

const send = mailer.sendMail.bind(mailer)

/**
 * Preserve diagnostics from known sendmail failures without exposing data from the message or path.
 * @param error - Error reported by the mail compiler or the sendmail process.
 * @returns A public delivery error.
 */
function publicSendmailError(error: unknown): Error {
  const failure = error as { code?: string; message?: string } | null
  const message = failure?.message ?? ''
  const code = failure?.code
  if (code && ['EACCES', 'ENOENT', 'ENOEXEC', 'EPERM', 'ENOTDIR'].includes(code)) {
    return Object.assign(new Error(`Sendmail could not be started (${code}).`), { code })
  }
  const exit =
    /^(?:Sendmail exited with code|Sendmail command not found, process exited with code) (\d{1,3})$/.exec(
      message,
    )
  if (exit) return new Error(`Sendmail exited with status ${exit[1]}.`)
  if (/^Sendmail was terminated by SIG[A-Z0-9]+$/.test(message)) return new Error(`${message}.`)
  if (message === 'Sendmail exited before the message was written') return new Error(`${message}.`)
  if (message === 'Can not send mail. Invalid envelope addresses.') {
    return new Error('Sendmail requires valid envelope addresses.')
  }
  return new Error('Sendmail could not queue the message.')
}

/** Observe Nodemailer's complete send, including compilation before the local binary starts. */
async function deliver(message: SendMailOptions): Promise<SendmailSentMessageInfo> {
  try {
    return await send(message)
  } catch (error) {
    trackBondFailure({
      bond: 'emails-sendmail',
      operation: 'send',
      error: { name: 'SendmailError' },
    })
    throw publicSendmailError(error)
  }
}

const deliverWithCallback = callbackify(deliver)
/** Preserve both public sendMail signatures on this transport instance. */
function trackedSend(message: SendMailOptions): Promise<SendmailSentMessageInfo>
function trackedSend(
  message: SendMailOptions,
  callback: SendMailCallback<SendmailSentMessageInfo>,
): void
function trackedSend(
  message: SendMailOptions,
  callback?: SendMailCallback<SendmailSentMessageInfo>,
): Promise<SendmailSentMessageInfo> | void {
  return callback ? deliverWithCallback(message, callback) : deliver(message)
}

/** Nodemailer transport with delivery telemetry for callback and promise sends. */
export const nodemailerTransport = Object.assign(mailer, { sendMail: trackedSend })

/**
 * Legacy export - the raw nodemailer transport.
 * @deprecated Use sendMail() or provider instead.
 */
export const transport = nodemailerTransport

/**
 * Legacy export - the raw nodemailer transport.
 * @deprecated Use sendMail() or provider instead.
 */
export const email = nodemailerTransport

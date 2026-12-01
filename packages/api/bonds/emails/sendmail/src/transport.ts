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
    throw error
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

import crypto from 'node:crypto'

import { get, getAnalytics, getLogger } from '@molecule/api-bond'
import { get as getConfig } from '@molecule/api-config'
import { findOne, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import type { MoleculeRequest } from '@molecule/api-resource'

import {
  DEFAULT_FORGOT_PASSWORD_GLOBAL_LIMIT,
  DEFAULT_FORGOT_PASSWORD_PER_ACCOUNT_LIMIT,
  DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_DAILY_LIMIT,
  DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_LIMIT,
  type ResetAccountInfo,
  type ResetEmailEntry,
  resolveUserResourceHooks,
} from '../hooks.js'
import type * as types from '../types.js'
import { hashResetToken } from '../utilities/hashResetToken.js'
import { normalizeEmail } from '../utilities/normalizeEmail.js'
import { consumeSecurityLimit, refundSecurityLimit } from '../utilities/securityLimits.js'

const analytics = getAnalytics()
const logger = getLogger()

/**
 * Escapes HTML special characters for safe interpolation in fallback multi-account reset emails.
 *
 * @param value - Raw string to escape.
 * @returns HTML-escaped string.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Request body for password reset initiation. */
export interface ForgotPasswordRequest extends MoleculeRequest {
  body: {
    email?: string
    identifier?: string
  }
}

/**
 * Generates a password reset token, stores its hash in the secrets table, and sends a reset
 * email via the bonded email provider. Returns 200 whether or not the account exists (or is
 * rate-limited), to prevent user enumeration. With no email provider bonded it returns 501
 * `user.error.passwordResetUnavailable` for every address, since no reset email can be sent.
 *
 * Email dispatch is non-blocking so SMTP/HTTP transport latency cannot act as an account-existence
 * timing oracle. Supports `email` or `identifier` plus `lookupResetAccounts`, `buildResetLink`,
 * `buildResetEmail`, and per-account / per-recipient rate limits via user resource hooks.
 * @param resource - The user resource configuration (name, tableName, schema, hooks).
 * @param resource.name - The resource name.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional. Ignored — the reset flow reads and writes secrets directly.
 * @param resource.hooks - Optional per-resource hooks and limit overrides.
 * @returns A request handler that responds with `{ statusCode: 200, body: { success: true } }`, or
 *   501 when no email provider is bonded.
 */
export const forgotPassword = ({
  name: _name,
  tableName,
  schema: _schema,
  hooks: resourceHooks,
}: types.HandlerResource) => {
  return async (req: ForgotPasswordRequest) => {
    try {
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
      const email = typeof rawBody.email === 'string' ? rawBody.email.trim() : ''
      const identifier = typeof rawBody.identifier === 'string' ? rawBody.identifier.trim() : ''
      const rawIdentifier = identifier || email

      if (!rawIdentifier) {
        return {
          statusCode: 400,
          body: { error: t('user.error.emailRequired'), errorKey: 'user.error.emailRequired' },
        }
      }

      // With no email provider bonded no reset email can go out for ANY account, so say so
      // instead of answering "success" and leaving the user waiting for an email that never
      // comes. The answer is decided before the lookup, the same for every address, so it
      // reveals nothing about which accounts exist.
      const emailProvider = get<{ sendMail(opts: Record<string, unknown>): Promise<unknown> }>(
        'email',
      )
      if (!emailProvider || typeof emailProvider.sendMail !== 'function') {
        logger.warn(
          'Password reset requested but no email provider is bonded, so no reset email can be sent. Bond an email transport (e.g. @molecule/api-emails-sendgrid) to enable password reset.',
        )
        return {
          statusCode: 501,
          body: {
            error: t('user.error.passwordResetUnavailable'),
            errorKey: 'user.error.passwordResetUnavailable',
          },
        }
      }

      const hooks = resolveUserResourceHooks(resourceHooks)

      let recipientEmail: string
      let accounts: ResetAccountInfo[]

      if (hooks.lookupResetAccounts) {
        const lookup = await hooks.lookupResetAccounts(rawIdentifier, req)
        if (
          !lookup ||
          !lookup.recipientEmail ||
          !Array.isArray(lookup.accounts) ||
          lookup.accounts.length === 0
        ) {
          return { statusCode: 200, body: { success: true } }
        }
        recipientEmail = lookup.recipientEmail
        accounts = lookup.accounts
      } else {
        // Find user by email — normalized to match how signup stores it. A raw
        // mixed-case lookup silently finds nothing, and the 200-no-reveal response
        // (anti-enumeration) then hides the failure: the user never gets a reset.
        const normalizedEmail = normalizeEmail(rawIdentifier)
        const user = normalizedEmail
          ? await findOne<types.Props>(tableName, [
              { field: 'email', operator: '=', value: normalizedEmail },
            ])
          : null

        if (!user) {
          // Don't reveal whether the email exists.
          return { statusCode: 200, body: { success: true } }
        }

        recipientEmail = email || rawIdentifier
        accounts = [
          {
            id: user.id,
            username: user.username,
            email: user.email,
            locale: ((user as Record<string, unknown>)?.locale as string | undefined) || undefined,
          },
        ]
      }

      // Enforce per-recipient (hourly & daily), global, and per-account reset caps BEFORE
      // writing tokens or sending mail. When capped, refund any earlier consumed request-level
      // slots and return 200 silently so neither account existence nor cap state is leaked.
      const perAccountLimit =
        hooks.forgotPasswordLimits?.perAccount === undefined
          ? DEFAULT_FORGOT_PASSWORD_PER_ACCOUNT_LIMIT
          : hooks.forgotPasswordLimits.perAccount
      const perRecipientLimit =
        hooks.forgotPasswordLimits?.perRecipient === undefined
          ? DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_LIMIT
          : hooks.forgotPasswordLimits.perRecipient
      const perRecipientDailyLimit =
        hooks.forgotPasswordLimits?.perRecipientDaily === undefined
          ? DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_DAILY_LIMIT
          : hooks.forgotPasswordLimits.perRecipientDaily
      const globalLimit =
        hooks.forgotPasswordLimits?.global === undefined
          ? DEFAULT_FORGOT_PASSWORD_GLOBAL_LIMIT
          : hooks.forgotPasswordLimits.global

      const normalizedRecipientKey =
        normalizeEmail(recipientEmail) ?? recipientEmail.trim().toLowerCase()
      const recipientLimitKey = `sec:forgot-password:recipient:${normalizedRecipientKey}`
      const recipientDailyLimitKey = `sec:forgot-password:recipient-daily:${normalizedRecipientKey}`
      const globalLimitKey = 'sec:forgot-password:global'

      const consumedRequestLimitKeys: string[] = []
      const refundConsumedRequestLimits = async (): Promise<void> => {
        for (const key of consumedRequestLimitKeys) {
          await refundSecurityLimit(key, 1)
        }
      }

      if (perRecipientLimit !== false) {
        const recipientResult = await consumeSecurityLimit(recipientLimitKey, perRecipientLimit)
        if (!recipientResult.allowed) {
          return { statusCode: 200, body: { success: true } }
        }
        consumedRequestLimitKeys.push(recipientLimitKey)
      }

      if (perRecipientDailyLimit !== false) {
        const recipientDailyResult = await consumeSecurityLimit(
          recipientDailyLimitKey,
          perRecipientDailyLimit,
        )
        if (!recipientDailyResult.allowed) {
          await refundConsumedRequestLimits()
          return { statusCode: 200, body: { success: true } }
        }
        consumedRequestLimitKeys.push(recipientDailyLimitKey)
      }

      if (globalLimit !== false) {
        const globalResult = await consumeSecurityLimit(globalLimitKey, globalLimit)
        if (!globalResult.allowed) {
          await refundConsumedRequestLimits()
          return { statusCode: 200, body: { success: true } }
        }
        consumedRequestLimitKeys.push(globalLimitKey)
      }

      const allowedAccounts: ResetAccountInfo[] = []
      for (const account of accounts) {
        if (perAccountLimit !== false) {
          const accountResult = await consumeSecurityLimit(
            `sec:forgot-password:account:${account.id}`,
            perAccountLimit,
          )
          if (!accountResult.allowed) {
            continue
          }
        }
        allowedAccounts.push(account)
      }

      if (allowedAccounts.length === 0) {
        await refundConsumedRequestLimits()
        return { statusCode: 200, body: { success: true } }
      }

      const appName = getConfig('APP_NAME', 'App') ?? 'App'
      // The site origin, or the app origin when only that one is configured: a deployment
      // that sets just APP_ORIGIN must still get a link in the email, not a bare token.
      const siteOrigin = getConfig('SITE_ORIGIN', '') || getConfig('APP_ORIGIN', '') || ''

      // Default the sender to the app's OWN domain (derived from SITE_ORIGIN),
      // never a placeholder like `noreply@example.com`: a provider (e.g. Mailgun)
      // rejects a `from` whose domain isn't its verified sending domain, so a
      // placeholder silently BOUNCES this reset email — a critical flow. An
      // explicit EMAIL_FROM still wins; the localhost fallback is dev-only (prod
      // sets SITE_ORIGIN).
      let defaultFrom = 'no-reply@localhost'
      try {
        if (siteOrigin) defaultFrom = `no-reply@${new URL(siteOrigin).hostname}`
      } catch (_error) {
        // Malformed SITE_ORIGIN — keep the localhost fallback.
      }
      const from = getConfig('EMAIL_FROM', defaultFrom) ?? defaultFrom

      const entries: ResetEmailEntry[] = []
      for (const account of allowedAccounts) {
        // Generate a reset token. The RAW token is emailed to the user; only its
        // sha256 hash is persisted, so a DB read never yields a usable token.
        const token = crypto.randomBytes(32).toString('hex')
        const passwordResetTokenAt = new Date().toISOString()

        await updateById(`${tableName}Secrets`, account.id, {
          passwordResetToken: hashResetToken(token),
          passwordResetTokenAt,
        })

        // The reset page prefills the address from the link: the follow-up login needs it.
        const resetUrl = hooks.buildResetLink
          ? hooks.buildResetLink({
              token,
              user: account,
              recipientEmail,
              origin: siteOrigin,
            })
          : siteOrigin
            ? `${siteOrigin}/reset-password?token=${token}&email=${encodeURIComponent(account.email ?? recipientEmail)}`
            : ''

        entries.push({ user: account, token, resetUrl })
      }

      let mailPayload: Record<string, unknown>

      if (hooks.buildResetEmail) {
        const rendered = hooks.buildResetEmail({
          recipientEmail,
          entries,
          appName,
          from,
        })
        mailPayload = {
          from: rendered.from ?? from,
          to: recipientEmail,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
        }
      } else if (entries.length === 1) {
        const entry = entries[0]!
        const locale = entry.user.locale || 'en'
        mailPayload = {
          from,
          to: recipientEmail,
          subject: t('user.email.passwordResetSubject', { appName }, { locale }),
          subjectKey: 'user.email.passwordResetSubject',
          text:
            t('user.email.passwordResetText', { token: entry.token }, { locale }) +
            '\n\n' +
            (entry.resetUrl
              ? t('user.email.passwordResetLink', { url: entry.resetUrl }, { locale })
              : ''),
          textKey: 'user.email.passwordResetText',
          html:
            t('user.email.passwordResetHtml', { token: entry.token }, { locale }) +
            (entry.resetUrl
              ? t('user.email.passwordResetHtmlLink', { url: entry.resetUrl }, { locale })
              : ''),
          htmlKey: 'user.email.passwordResetHtml',
        }
      } else {
        const primaryLocale = entries[0]?.user.locale || 'en'
        const textBlocks = entries.map((entry) => {
          const label = entry.user.username || entry.user.email || entry.user.id
          const locale = entry.user.locale || primaryLocale
          const tokenText = t('user.email.passwordResetText', { token: entry.token }, { locale })
          const linkText = entry.resetUrl
            ? `\n${t('user.email.passwordResetLink', { url: entry.resetUrl }, { locale })}`
            : ''
          return `${label}:\n${tokenText}${linkText}`
        })
        const htmlBlocks = entries.map((entry) => {
          const label = escapeHtml(entry.user.username || entry.user.email || entry.user.id)
          const locale = entry.user.locale || primaryLocale
          const tokenHtml = t(
            'user.email.passwordResetHtml',
            { token: escapeHtml(entry.token) },
            { locale },
          )
          const linkHtml = entry.resetUrl
            ? t('user.email.passwordResetHtmlLink', { url: escapeHtml(entry.resetUrl) }, { locale })
            : ''
          return `<div><p><strong>${label}</strong></p>${tokenHtml}${linkHtml}</div>`
        })
        mailPayload = {
          from,
          to: recipientEmail,
          subject: t('user.email.passwordResetSubject', { appName }, { locale: primaryLocale }),
          subjectKey: 'user.email.passwordResetSubject',
          text: textBlocks.join('\n\n'),
          textKey: 'user.email.passwordResetText',
          html: htmlBlocks.join('\n'),
          htmlKey: 'user.email.passwordResetHtml',
        }
      }

      for (const account of allowedAccounts) {
        analytics
          .track({ name: 'user.password_reset_requested', userId: account.id })
          .catch((error) => {
            logger.debug('user.password_reset_requested analytics track failed', {
              error,
              userId: account.id,
            })
          })
      }

      // Dispatch email synchronously WITHOUT awaiting transport completion so slow SMTP/HTTP
      // calls cannot create an account-existence response-time oracle.
      try {
        void Promise.resolve(emailProvider.sendMail(mailPayload)).catch((error) => {
          logger.error('Failed to send password reset email:', error)
        })
      } catch (error) {
        logger.error('Failed to send password reset email:', error)
      }

      return { statusCode: 200, body: { success: true } }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToProcessPasswordReset'),
          errorKey: 'user.error.failedToProcessPasswordReset',
        },
      }
    }
  }
}

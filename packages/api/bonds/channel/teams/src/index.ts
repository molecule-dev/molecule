/**
 * Microsoft Teams channel bond for molecule.dev.
 *
 * Implements the {@link ChannelProvider} interface from `@molecule/api-channel`
 * with global `fetch` and `node:crypto` (no Microsoft SDK). The recipient
 * string picks the transport: `'webhook'` posts an Adaptive Card through a
 * Power Automate Workflows webhook (`TEAMS_WEBHOOK_URL`), and
 * `'<teamId>/<channelId>'` posts through Microsoft Graph with a delegated
 * token (`TEAMS_ACCESS_TOKEN`). Any other recipient (a channel name, the
 * webhook URL itself) throws. Inbound Teams outgoing-webhook requests are
 * verified with `TEAMS_WEBHOOK_SECRET` and parsed into `InboundMessage`.
 *
 * @example
 * ```typescript
 * import { requireProviderByName, setProvider } from '@molecule/api-channel'
 * import { buildOutgoingWebhookReply, provider } from '@molecule/api-channel-teams'
 *
 * setProvider('teams', provider)
 * const teams = requireProviderByName('teams')
 *
 * // Through the Workflows webhook (TEAMS_WEBHOOK_URL).
 * await teams.sendMessage('webhook', { kind: 'text', text: 'Order #1042 shipped' })
 *
 * // Through Microsoft Graph (TEAMS_ACCESS_TOKEN), as a reply in a thread.
 * const sent = await teams.sendMessage('00000000-0000-0000-0000-000000000000/19:abc@thread.tacv2', {
 *   kind: 'rich',
 *   text: 'Build failed',
 *   buttons: [{ label: 'Open logs', value: 'https://ci.example.com/runs/42' }],
 *   thread_id: '1700000000000',
 * })
 * console.log(sent.messageId)
 *
 * // Inside an outgoing-webhook route handler (raw body, not re-serialized JSON).
 * const rawBody = '{"type":"message","id":"1","from":{"id":"29:abc"},"text":"<at>Bot</at> help"}'
 * const headers: Record<string, string> = { authorization: 'HMAC ...' }
 * if (teams.verifyWebhookSignature(headers, rawBody)) {
 *   const inbound = teams.parseInbound(rawBody)
 *   const reply = buildOutgoingWebhookReply(`You said: ${inbound.text ?? ''}`)
 *   console.log(JSON.stringify(reply))
 * }
 * ```
 *
 * @remarks
 * - **Workflows webhooks only post cards.** Every `'webhook'` send is wrapped
 *   in an Adaptive Card (text becomes a `TextBlock`), the workflow answers
 *   `202 Accepted`, and `messageId` is the workflow run id, not a Teams
 *   message id. `thread_id` is ignored on this transport. The old Office 365
 *   connector URLs (`*.webhook.office.com`) are retired; create the URL with
 *   the "Post to a channel when a webhook request is received" workflow.
 * - **Graph needs a DELEGATED token with `ChannelMessage.Send`.** Application
 *   (client-credentials) tokens cannot post channel messages. Delegated tokens
 *   expire after about an hour, so a static `TEAMS_ACCESS_TOKEN` works only for
 *   short tests: in production pass `createProvider({ accessToken: async () => … })`
 *   that refreshes it. `teamId` is the team's group GUID; `channelId` looks like
 *   `19:…@thread.tacv2`. `thread_id` is the root message id and posts to
 *   `/replies`.
 * - **Buttons cannot report clicks.** `listSupportedFeatures().buttons` is
 *   `false`: a card posted without a Bot Framework bot cannot deliver a click
 *   back. On `kind: 'rich'`, a button whose `value` is an https URL renders as
 *   an `Action.OpenUrl` link button; every other button is dropped.
 * - **Attachments must be https URLs.** Images render inline, other files as
 *   links; inline `data` bytes are dropped (upload them somewhere first).
 * - **Verify against the RAW body bytes.** The HMAC covers the exact request
 *   body, keyed by the base64-DECODED security token, so verify before any
 *   JSON parsing middleware re-serializes it. There is no timestamp, so the
 *   signature gives no replay protection; dedupe on the activity `id` if needed.
 * - **Answer an outgoing webhook in the HTTP response** within 5 seconds with
 *   `buildOutgoingWebhookReply(text)`. Inbound activities do not carry the
 *   team's group GUID, so a Graph reply needs the team id from your own config.
 * - `parseInbound` removes the `<at>…</at>` mention of the webhook itself from
 *   `text`; `from` is the sender's Entra object id when present, else the
 *   Teams user id; `thread_id` is the thread's root message id.
 * - Neither the token nor the webhook URL (it embeds a signature) is ever put
 *   in an error message. Vendor failures throw `TeamsApiError` (`status`,
 *   `code`, `body`, `retryAfterSeconds`) and report `bond.failure` telemetry.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'

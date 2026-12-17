/**
 * DocuSign e-signature provider.
 *
 * Implements `@molecule/api-esign`'s `EsignProvider` interface against the
 * DocuSign eSignature REST API v2.1. A signature request is an envelope:
 *
 * - `Buffer` documents are sent inline as `documentBase64`.
 * - `{ url }` documents are downloaded by this server (https only, no
 *   redirects, at most 25 MB) and sent inline — DocuSign cannot fetch an
 *   arbitrary URL itself.
 * - `{ templateId, prefill }` documents use a composite template: the server
 *   template plus an inline template that binds each signer to a template
 *   role and fills template fields by their Data Label.
 *
 * Signers sign in parallel (routing order 1); CC recipients get the completed
 * envelope after every signer finished. Webhooks are DocuSign Connect
 * deliveries verified by HMAC-SHA256 (see `webhook.ts`).
 *
 * @see https://developers.docusign.com/docs/esign-rest-api/reference/envelopes/
 *
 * @module
 */

import { BlockList, isIP } from 'node:net'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type {
  CreateSignatureRequestInput,
  EsignProvider,
  EsignWebhookEvent,
  SignatureRequest,
  Signer,
  SignerWithStatus,
} from '@molecule/api-esign'

import { docusignRequest, trackDocuSignFailure } from './client.js'
import { mapEnvelopeStatus, normalizeEnvelope, parseEnvelope } from './envelope.js'
import { DocuSignWebhookError, processConnectWebhook } from './webhook.js'

const logger = getLogger()

/** DocuSign's per-document size limit, also enforced on downloaded `{ url }` documents. */
export const DOCUSIGN_MAX_DOCUMENT_BYTES = 25 * 1024 * 1024

/** DocuSign rejects an `emailSubject` longer than this. */
const MAX_EMAIL_SUBJECT_LENGTH = 100

/** The reason recorded on an envelope voided by {@link cancelSignatureRequest}. */
const VOIDED_REASON = 'Cancelled by the sender.'

/**
 * A `{ url }` document that cannot be used: not an https URL, a private or
 * loopback host, a failed download, an empty file, or a file over
 * {@link DOCUSIGN_MAX_DOCUMENT_BYTES}. The message never contains the URL
 * (pre-signed URLs carry credentials in their query string).
 */
export class DocuSignDocumentUrlError extends Error {
  /**
   * Builds the error.
   *
   * @param message - What was wrong with the document URL.
   */
  constructor(message: string) {
    super(message)
    this.name = 'DocuSignDocumentUrlError'
  }
}

/** Address ranges a `{ url }` document may never be downloaded from. */
const blockedAddresses = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 127],
  ['::ffff:0:0', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv6')
}

/**
 * Validates a `{ url }` document location before this server downloads it.
 *
 * @param url - The document URL.
 * @returns The parsed URL.
 * @throws {DocuSignDocumentUrlError} When the URL is not https, carries credentials, or names a local or private host.
 */
const assertDownloadableUrl = (url: string): URL => {
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  if (!parsed || parsed.protocol !== 'https:') {
    throw new DocuSignDocumentUrlError(
      'DocuSign document URLs must be absolute https URLs; pass a Buffer for anything else.',
    )
  }
  if (parsed.username || parsed.password) {
    throw new DocuSignDocumentUrlError('DocuSign document URLs must not contain credentials.')
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const family = isIP(host)
  const blocked =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    (family === 4 && blockedAddresses.check(host, 'ipv4')) ||
    (family === 6 && blockedAddresses.check(host, 'ipv6'))
  if (blocked) {
    throw new DocuSignDocumentUrlError(
      'DocuSign document URLs must point at a public host; pass a Buffer for local files.',
    )
  }
  return parsed
}

/**
 * Downloads a `{ url }` document, streaming so an oversized file is cut off
 * at {@link DOCUSIGN_MAX_DOCUMENT_BYTES} instead of being buffered whole.
 *
 * @param url - The validated document URL.
 * @returns The document bytes.
 * @throws {DocuSignDocumentUrlError} On a non-2xx answer, an empty file, or an oversized file.
 */
const downloadDocument = async (url: URL): Promise<Buffer> => {
  const response = await fetch(url, { redirect: 'error' })
  if (!response.ok) {
    await response.body?.cancel().catch((_error) => undefined)
    throw new DocuSignDocumentUrlError(
      `Could not download the DocuSign document URL (HTTP ${response.status}).`,
    )
  }
  const tooLarge = new DocuSignDocumentUrlError(
    `The DocuSign document is larger than DocuSign's ${DOCUSIGN_MAX_DOCUMENT_BYTES / (1024 * 1024)} MB limit.`,
  )
  if (Number(response.headers.get('content-length')) > DOCUSIGN_MAX_DOCUMENT_BYTES) {
    await response.body?.cancel().catch((_error) => undefined)
    throw tooLarge
  }
  const chunks: Uint8Array[] = []
  let total = 0
  if (response.body) {
    const reader = response.body.getReader()
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      total += next.value.byteLength
      if (total > DOCUSIGN_MAX_DOCUMENT_BYTES) {
        await reader.cancel().catch((_error) => undefined)
        throw tooLarge
      }
      chunks.push(next.value)
    }
  }
  if (total === 0) {
    throw new DocuSignDocumentUrlError('The DocuSign document URL returned an empty file.')
  }
  return Buffer.concat(chunks, total)
}

/**
 * Derives the document name for a `{ url }` document: the given filename,
 * else the URL's last path segment, else `document.pdf`.
 *
 * @param url - The document URL.
 * @param filename - The caller-supplied filename.
 * @returns The document name.
 */
const documentNameFor = (url: URL, filename: string | undefined): string => {
  if (filename?.trim()) return filename.trim()
  const segment = url.pathname.split('/').pop() ?? ''
  return decodePathSegment(segment).trim() || 'document.pdf'
}

/**
 * Percent-decodes one URL path segment.
 *
 * @param segment - The raw path segment.
 * @returns The decoded segment, or the raw one when it holds a malformed escape.
 */
const decodePathSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment)
  } catch (_error) {
    // Intentional: a malformed percent-escape keeps the raw segment — still a usable name.
    return segment
  }
}

/**
 * Reads the file extension DocuSign uses to convert a document.
 *
 * @param name - The document name.
 * @returns The lower-cased extension, defaulting to `pdf`.
 */
const fileExtensionOf = (name: string): string =>
  /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? 'pdf'

/** A DocuSign `documents[]` entry. */
interface DocuSignDocumentPayload {
  documentId: string
  name: string
  fileExtension: string
  documentBase64: string
}

/**
 * Builds the `carbonCopies[]` recipients. DocuSign requires a name, so the
 * address doubles as one.
 *
 * @param ccs - CC email addresses.
 * @param firstRecipientId - Recipient id of the first CC (after the signers).
 * @param routingOrder - Routing order that delivers the copy after every signer.
 * @returns The CC recipients.
 */
const buildCarbonCopies = (
  ccs: string[],
  firstRecipientId: number,
  routingOrder: string,
): Array<Record<string, string>> =>
  ccs.map((email, index) => ({
    email,
    name: email,
    recipientId: String(firstRecipientId + index),
    routingOrder,
  }))

/**
 * Builds the envelope definition for an inline (`Buffer` or `{ url }`) document.
 *
 * @param input - The signature request input.
 * @param document - The document entry.
 * @returns The envelope definition.
 */
const buildDocumentEnvelope = (
  input: CreateSignatureRequestInput,
  document: DocuSignDocumentPayload,
): Record<string, unknown> => {
  const ccs = input.ccs ?? []
  return {
    emailSubject: input.title.slice(0, MAX_EMAIL_SUBJECT_LENGTH),
    ...(input.message ? { emailBlurb: input.message } : {}),
    status: 'sent',
    documents: [document],
    recipients: {
      signers: input.signers.map((signer, index) => ({
        email: signer.email,
        name: signer.name,
        recipientId: String(index + 1),
        routingOrder: '1',
        ...(signer.role ? { roleName: signer.role } : {}),
      })),
      ...(ccs.length > 0
        ? { carbonCopies: buildCarbonCopies(ccs, input.signers.length + 1, '2') }
        : {}),
    },
  }
}

/**
 * Turns a template prefill map into DocuSign tabs matched by Data Label:
 * booleans set checkbox tabs, strings and numbers set text tabs.
 *
 * @param prefill - The prefill map.
 * @returns The tabs, or `undefined` when there is nothing to prefill.
 */
const buildPrefillTabs = (
  prefill: Record<string, string | number | boolean> | undefined,
): Record<string, Array<Record<string, string>>> | undefined => {
  const entries = Object.entries(prefill ?? {})
  if (entries.length === 0) return undefined
  const textTabs = entries
    .filter(([, value]) => typeof value !== 'boolean')
    .map(([tabLabel, value]) => ({ tabLabel, value: String(value) }))
  const checkboxTabs = entries
    .filter(([, value]) => typeof value === 'boolean')
    .map(([tabLabel, value]) => ({ tabLabel, selected: value ? 'true' : 'false' }))
  return {
    ...(textTabs.length > 0 ? { textTabs } : {}),
    ...(checkboxTabs.length > 0 ? { checkboxTabs } : {}),
  }
}

/**
 * The template role a signer fills: their `role`, else `Signer N`.
 *
 * @param signer - The signer.
 * @param index - The signer's position.
 * @returns The role name.
 */
const templateRoleOf = (signer: Signer, index: number): string =>
  signer.role || `Signer ${index + 1}`

/**
 * Builds the composite-template envelope definition for a template document.
 *
 * @param input - The signature request input.
 * @param templateId - The DocuSign template id.
 * @param prefill - Template field values keyed by Data Label.
 * @returns The envelope definition.
 */
const buildTemplateEnvelope = (
  input: CreateSignatureRequestInput,
  templateId: string,
  prefill: Record<string, string | number | boolean> | undefined,
): Record<string, unknown> => {
  const ccs = input.ccs ?? []
  const tabs = buildPrefillTabs(prefill)
  return {
    emailSubject: input.title.slice(0, MAX_EMAIL_SUBJECT_LENGTH),
    ...(input.message ? { emailBlurb: input.message } : {}),
    status: 'sent',
    compositeTemplates: [
      {
        compositeTemplateId: '1',
        serverTemplates: [{ sequence: '1', templateId }],
        inlineTemplates: [
          {
            sequence: '2',
            recipients: {
              signers: input.signers.map((signer, index) => ({
                email: signer.email,
                name: signer.name,
                roleName: templateRoleOf(signer, index),
                recipientId: String(index + 1),
                ...(tabs ? { tabs } : {}),
              })),
              ...(ccs.length > 0
                ? {
                    carbonCopies: buildCarbonCopies(
                      ccs,
                      input.signers.length + 1,
                      String(input.signers.length + 1),
                    ),
                  }
                : {}),
            },
          },
        ],
      },
    ],
  }
}

/**
 * Builds the envelope definition for any `EsignDocument` form, downloading a
 * `{ url }` document first.
 *
 * @param input - The signature request input.
 * @returns The envelope definition and the signers as sent.
 */
const buildEnvelope = async (
  input: CreateSignatureRequestInput,
): Promise<{ definition: Record<string, unknown>; signers: Signer[] }> => {
  const { document } = input
  if (Buffer.isBuffer(document)) {
    return {
      definition: buildDocumentEnvelope(input, {
        documentId: '1',
        name: 'document.pdf',
        fileExtension: 'pdf',
        documentBase64: document.toString('base64'),
      }),
      signers: input.signers,
    }
  }
  if ('templateId' in document) {
    return {
      definition: buildTemplateEnvelope(input, document.templateId, document.prefill),
      signers: input.signers.map((signer, index) => ({
        ...signer,
        role: templateRoleOf(signer, index),
      })),
    }
  }
  const url = assertDownloadableUrl(document.url)
  let bytes: Buffer
  try {
    bytes = await downloadDocument(url)
  } catch (error) {
    trackDocuSignFailure('createSignatureRequest', error)
    throw error
  }
  const name = documentNameFor(url, document.filename)
  return {
    definition: buildDocumentEnvelope(input, {
      documentId: '1',
      name,
      fileExtension: fileExtensionOf(name),
      documentBase64: bytes.toString('base64'),
    }),
    signers: input.signers,
  }
}

/**
 * Creates and sends a DocuSign envelope for the signature request.
 *
 * @param input - Title (the email subject, cut to 100 characters), signers, document, CCs and message.
 * @returns The new signature request: `awaiting_signatures`, every signer `pending`.
 * @throws {TypeError} When `signers` is empty.
 * @throws {DocuSignDocumentUrlError} When a `{ url }` document cannot be used.
 * @throws {DocuSignApiError} When DocuSign rejects the envelope.
 */
export const createSignatureRequest = async (
  input: CreateSignatureRequestInput,
): Promise<SignatureRequest> => {
  try {
    if (input.signers.length === 0) {
      throw new TypeError('createSignatureRequest needs at least one signer.')
    }
    const { definition, signers } = await buildEnvelope(input)
    const response = await docusignRequest({
      method: 'POST',
      path: '/envelopes',
      body: definition,
      operation: 'createSignatureRequest',
    })
    const created = parseEnvelope(await response.json())
    if (!created?.envelopeId) {
      throw new Error('DocuSign did not return an envelopeId for the new envelope.')
    }
    return {
      id: created.envelopeId,
      status: mapEnvelopeStatus(created),
      signers: signers.map((signer): SignerWithStatus => ({ ...signer, status: 'pending' })),
    }
  } catch (error) {
    logger.error('DocuSign createSignatureRequest error:', error)
    throw error
  }
}

/**
 * Retrieves the current state of a DocuSign envelope, with its signers.
 *
 * @param id - The envelope id.
 * @returns The normalized signature request.
 * @throws {DocuSignApiError} When DocuSign rejects the request (e.g. `ENVELOPE_DOES_NOT_EXIST`).
 */
export const getSignatureRequest = async (id: string): Promise<SignatureRequest> => {
  try {
    const response = await docusignRequest({
      method: 'GET',
      path: `/envelopes/${encodeURIComponent(id)}?include=recipients`,
      operation: 'getSignatureRequest',
    })
    const envelope = parseEnvelope(await response.json()) ?? {}
    return normalizeEnvelope({ ...envelope, envelopeId: envelope.envelopeId || id })
  } catch (error) {
    logger.error('DocuSign getSignatureRequest error:', error)
    throw error
  }
}

/**
 * Voids a sent DocuSign envelope. DocuSign refuses to void a completed or
 * already-voided envelope; that refusal is thrown, never treated as success.
 *
 * @param id - The envelope id.
 * @throws {DocuSignApiError} When DocuSign refuses (e.g. `ENVELOPE_CANNOT_VOID_INVALID_STATE`).
 */
export const cancelSignatureRequest = async (id: string): Promise<void> => {
  try {
    const response = await docusignRequest({
      method: 'PUT',
      path: `/envelopes/${encodeURIComponent(id)}`,
      body: { status: 'voided', voidedReason: VOIDED_REASON },
      operation: 'cancelSignatureRequest',
    })
    await response.body?.cancel().catch((_error) => undefined)
  } catch (error) {
    logger.error('DocuSign cancelSignatureRequest error:', error)
    throw error
  }
}

/**
 * Downloads every document of the envelope combined into one PDF.
 *
 * @param id - The envelope id.
 * @returns The combined PDF bytes.
 * @throws {DocuSignApiError} When DocuSign rejects the request.
 */
export const getSignedDocument = async (id: string): Promise<Buffer> => {
  try {
    const response = await docusignRequest({
      method: 'GET',
      path: `/envelopes/${encodeURIComponent(id)}/documents/combined`,
      accept: 'application/pdf',
      operation: 'getSignedDocument',
    })
    return Buffer.from(await response.arrayBuffer())
  } catch (error) {
    logger.error('DocuSign getSignedDocument error:', error)
    throw error
  }
}

/**
 * Verifies and normalizes a DocuSign Connect webhook delivery.
 *
 * @param headers - The HTTP request headers (must include `X-DocuSign-Signature-1`).
 * @param body - The RAW request body (string or Buffer) — e.g. `req.rawBody` — never the parsed JSON.
 * @returns The normalized event.
 * @throws {DocuSignWebhookError} On a missing or invalid signature (tagged 400).
 */
export const processWebhook = async (
  headers: Record<string, string | string[] | undefined>,
  body: unknown,
): Promise<EsignWebhookEvent> => {
  try {
    return processConnectWebhook(headers, body)
  } catch (error) {
    if (error instanceof DocuSignWebhookError) {
      logger.warn('DocuSign webhook rejected:', error.message)
    } else {
      logger.error('DocuSign processWebhook error:', error)
    }
    throw error
  }
}

/**
 * The DocuSign provider implementing the `EsignProvider` interface.
 */
export const provider: EsignProvider = {
  createSignatureRequest,
  getSignatureRequest,
  cancelSignatureRequest,
  getSignedDocument,
  processWebhook,
}

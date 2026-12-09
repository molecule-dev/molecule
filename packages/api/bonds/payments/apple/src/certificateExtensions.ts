import type { X509Certificate } from 'node:crypto'

const KEY_USAGE = '551d0f'

interface Element {
  tag: number
  bytes: Buffer
}

/** Read the DER fields of the certificate that Node's crypto parser already accepted. */
function fields(data: Buffer): Element[] {
  const result: Element[] = []
  let offset = 0
  while (offset < data.length) {
    if (data.length - offset < 2) throw new Error('Incomplete App Store certificate extension.')
    const tag = data[offset++]!
    let size = data[offset++]!
    if (size >= 0x80) {
      const width = size & 0x7f
      if (width < 1 || width > 4 || offset + width > data.length) {
        throw new Error('Invalid App Store certificate extension length.')
      }
      size = data.readUIntBE(offset, width)
      offset += width
    }
    if (offset + size > data.length) throw new Error('Incomplete App Store certificate extension.')
    result.push({ tag, bytes: data.subarray(offset, offset + size) })
    offset += size
  }
  return result
}

/** Read a certificate's actual extension sequence and enforce its signing role and purpose. */
export function requireSigningUsage(
  certificate: X509Certificate,
  authority: boolean,
  purpose?: string,
): void {
  const [envelope] = fields(certificate.raw)
  const [signed] = envelope?.tag === 0x30 ? fields(envelope.bytes) : []
  const extensions =
    signed?.tag === 0x30 ? fields(signed.bytes).find(({ tag }) => tag === 0xa3) : undefined
  const [sequence] = extensions ? fields(extensions.bytes) : []
  let usage: Buffer | undefined
  let hasPurpose = purpose === undefined
  for (const extension of sequence?.tag === 0x30 ? fields(sequence.bytes) : []) {
    if (extension.tag !== 0x30) continue
    const [oid, ...values] = fields(extension.bytes)
    const value = values.at(-1)
    if (oid?.tag !== 0x06 || value?.tag !== 0x04) continue
    const identifier = oid.bytes.toString('hex')
    if (identifier === purpose) hasPurpose = true
    if (identifier === KEY_USAGE) {
      const [usageField] = fields(value.bytes)
      if (usageField?.tag === 0x03 && usageField.bytes.length > 1) usage = usageField.bytes
    }
  }
  const mask = authority ? 0x04 : 0x80
  if (certificate.ca !== authority || !hasPurpose || !usage || !(usage[1]! & mask)) {
    throw new Error('The App Store signing certificate lacks the required trust purpose.')
  }
}

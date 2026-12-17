/**
 * Local SVG QR-code generation and `otpauth://` URI validation for two-factor
 * authentication setup.
 *
 * @module
 */

import qrcode from 'qrcode-generator'

/**
 * Returns `true` when `url` is a safe `otpauth://` authenticator URI.
 *
 * @param url - Candidate authenticator URI.
 * @returns Whether `url` starts with the `otpauth://` scheme.
 */
export function isOtpAuthUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^otpauth:\/\//i.test(url.trim())
}

/**
 * Encodes a string (such as an `otpauth://` TOTP URI) into a crisp black-on-white
 * SVG `data:` URL locally in the browser so two-factor secrets never leave the page.
 *
 * @param value - The string to encode into the QR matrix.
 * @param size - Output SVG width and height in pixels. Defaults to `176`.
 * @returns An `image/svg+xml` data URL, or `''` if the input cannot be encoded.
 */
export function buildQrSvgDataUrl(value: string, size = 176): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  try {
    const qr = qrcode(0, 'M')
    qr.addData(trimmed)
    qr.make()
    const count = qr.getModuleCount()
    const margin = 2
    const viewSize = count + margin * 2
    const segments: string[] = []
    for (let row = 0; row < count; row++) {
      let col = 0
      while (col < count) {
        if (qr.isDark(row, col)) {
          const runStart = col
          while (col < count && qr.isDark(row, col)) col++
          const runLen = col - runStart
          segments.push(`M${runStart + margin} ${row + margin}h${runLen}v1h-${runLen}z`)
        } else {
          col++
        }
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges"><rect width="${viewSize}" height="${viewSize}" fill="#fff"/><path d="${segments.join('')}" fill="#000"/></svg>`
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  } catch (_error) {
    // Unencodable input (e.g. exceeding QR capacity) degrades cleanly to no image.
    return ''
  }
}

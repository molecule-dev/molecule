import qrcode from 'qrcode-generator'
import { type JSX, useId } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Path, Rect, type ShapeNode, Svg, SvgImage } from '@molecule/app-ui-react/elements'

/** QR error-correction level. `L` ≈ 7%, `M` ≈ 15%, `Q` ≈ 25%, `H` ≈ 30%. */
export type QrErrorCorrectionLevel = 'L' | 'M' | 'Q' | 'H'

/** Optional center-logo overlay descriptor. */
export interface QrCodeLogo {
  /** Image URL or data URI to render in the center of the QR code. */
  src: string
  /**
   * Pixel size of the (square) logo. Defaults to 20% of `size`. Caller is
   * responsible for keeping the logo small enough that the code still scans;
   * use `errorCorrection='H'` when overlaying a logo.
   */
  size?: number
  /**
   * Accessible description of the QR code. The logo image itself is
   * decorative (`<image>` sits inside the `role="img"` SVG, whose children are
   * presentational, so its own label would never be read): when this is set,
   * the text becomes the SVG's `<desc>`, named by the SVG's
   * `aria-describedby`. Omit it for a purely decorative logo.
   */
  alt?: string
}

/** QrCode component props. */
export interface QrCodeProps {
  /** String value to encode (URL, ticket id, ballot link, etc.). */
  value: string
  /** Output SVG width/height in pixels. Defaults to 200. */
  size?: number
  /** Error-correction level. Defaults to `'M'`. Use `'H'` if overlaying a logo. */
  errorCorrection?: QrErrorCorrectionLevel
  /**
   * Foreground (dark module) color. Defaults to `'#000'`. Data, not theme: a QR
   * code must be dark modules on a light background whatever the theme, because
   * scanners need that contrast.
   */
  fgColor?: string
  /**
   * Background color. Defaults to `'#fff'`. Data, for the same reason as
   * {@link QrCodeProps.fgColor}.
   */
  bgColor?: string
  /** Quiet-zone margin in modules. Defaults to 2. */
  margin?: number
  /** Optional center logo overlay. */
  logo?: QrCodeLogo
  /**
   * Override the auto-generated `aria-label`. The default is the translated
   * `qrCode.aria.label` key with `{{value}}` interpolated.
   */
  ariaLabel?: string
  /** Extra classes merged onto the SVG root via `cm.cn`. */
  className?: string
  /** Optional custom SVG content rendered inside the root SVG. */
  children?: ShapeNode
}

/**
 * Build the contiguous-run path data for the dark modules in a QR matrix. We
 * collapse horizontal runs of dark modules into a single `M h Z` instruction
 * per run, which is dramatically smaller than per-module rectangles while
 * still rendering pixel-perfect.
 *
 * @param qr - The fully-built QR code object.
 * @param margin - Quiet-zone margin in modules.
 * @returns SVG path `d` attribute string.
 */
export function buildQrPath(
  qr: { getModuleCount: () => number; isDark: (row: number, col: number) => boolean },
  margin: number,
): string {
  const moduleCount = qr.getModuleCount()
  const segments: string[] = []
  for (let row = 0; row < moduleCount; row++) {
    let col = 0
    while (col < moduleCount) {
      if (qr.isDark(row, col)) {
        const runStart = col
        while (col < moduleCount && qr.isDark(row, col)) col++
        const runLen = col - runStart
        segments.push(`M${runStart + margin} ${row + margin}h${runLen}v1h-${runLen}z`)
      } else {
        col++
      }
    }
  }
  return segments.join('')
}

/**
 * Render a QR code as a crisp, scalable SVG. Accepts any string value
 * (URL, redemption code, ticket token, ballot link, etc.) and optionally
 * overlays a small center logo.
 *
 * Styling routes through `@molecule/app-ui`'s `getClassMap()` for the
 * container; the only inline color attributes are the SVG `fill`s on the
 * background rect and the dark-modules path (real SVG attributes — not
 * Tailwind classes). Those two colours are data, not theme: a QR code must be
 * dark modules on a light background whatever the theme (scanners need the
 * contrast), so `fgColor`/`bgColor` keep their literal black-and-white
 * defaults. Translations come from `@molecule/app-locales-qr-code`.
 *
 * Used by coupon-deals-platform (redemption codes), restaurant-ordering
 * (table tokens), event-ticketing (tickets), voting-polling (ballot links).
 *
 * @param props - Component props.
 * @returns The QR code SVG element.
 */
export function QrCode({
  value,
  size = 200,
  errorCorrection = 'M',
  fgColor = '#000',
  bgColor = '#fff',
  margin = 2,
  logo,
  ariaLabel,
  className,
  children,
}: QrCodeProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const descId = useId()

  // typeNumber=0 lets the library pick the smallest type that fits.
  const qr = qrcode(0, errorCorrection)
  qr.addData(value)
  qr.make()

  const moduleCount = qr.getModuleCount()
  const totalModules = moduleCount + margin * 2
  const pathData = buildQrPath(qr, margin)

  const label =
    ariaLabel ?? t('qrCode.aria.label', { value }, { defaultValue: 'QR code for {{value}}' })

  // Logo geometry computed in viewBox (module) units so it scales with the
  // QR matrix regardless of `size`. Default to ~20% of the matrix.
  const logoModuleSize = logo?.size ? (logo.size / size) * totalModules : totalModules * 0.2
  const logoOffset = (totalModules - logoModuleSize) / 2

  // The logo's alt text describes the whole code, not the overlay: an
  // `<image>` inside the `role="img"` SVG is presentational, so its own
  // `aria-label` would never reach the accessibility tree. It becomes the
  // SVG's `<desc>` instead, named by `aria-describedby`.
  const description = logo?.alt ? logo.alt : undefined

  // The module fills are data, not theme: a QR code must be dark modules on a
  // light background whatever the theme, because scanners need the contrast.
  // That is why `fgColor`/`bgColor` default to literal black and white.
  return (
    <Svg
      width={size}
      height={size}
      viewBox={`0 0 ${totalModules} ${totalModules}`}
      role="img"
      aria-label={label}
      aria-describedby={description ? descId : undefined}
      data-mol-id="qr-code"
      className={cm.cn(className)}
      webShapeRendering="crispEdges"
      metadata={description ? { description: { id: descId, text: description } } : undefined}
    >
      <Rect
        x={0}
        y={0}
        width={totalModules}
        height={totalModules}
        fill={bgColor}
        data-mol-id="qr-code-bg"
      />
      <Path d={pathData} fill={fgColor} data-mol-id="qr-code-modules" />
      {logo ? (
        <SvgImage
          href={logo.src}
          x={logoOffset}
          y={logoOffset}
          width={logoModuleSize}
          height={logoModuleSize}
          preserveAspectRatio="xMidYMid meet"
          data-mol-id="qr-code-logo"
        />
      ) : null}
      {children}
    </Svg>
  )
}

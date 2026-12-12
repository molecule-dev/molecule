import Foundation
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

#if os(Linux)
  import CZlib

  /// Noninterlaced 8-bit PNG. The decoded length is checked before inflating
  /// IDAT and every chunk's CRC covers its type and payload.
  private struct CropPNG {
    var width = 0
    var height = 0
    var channels = 0
    var color = 0
    var palette: [UInt8] = []
    var transparency: [UInt8] = []
    var compressed: [UInt8] = []
    init(_ data: Data) throws {
      let bytes = Array(data)
      guard bytes.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else { throw CropError.encoding }
      func word(_ i: Int) -> Int {
        bytes[i..<(i + 4)].reduce(0) { ($0 << 8) | Int($1) }
      }
      var index = 8
      while bytes.count - index >= 12 {
        let n = word(index)
        guard n <= bytes.count - index - 12 else { throw CropError.encoding }
        let start = index + 8
        let end = start + n
        let crc = bytes.withUnsafeBufferPointer { pointer in
          crc32(0, pointer.baseAddress?.advanced(by: index + 4), UInt32(n + 4))
        }
        guard Int(crc) == word(end) else { throw CropError.encoding }
        let type = String(decoding: bytes[index + 4..<start], as: UTF8.self)
        guard index > 8 || type == "IHDR" else { throw CropError.encoding }
        switch type {
        case "IHDR":
          guard index == 8, n == 13, bytes[start + 8] == 8,
            bytes[start + 10..<end].allSatisfy({ $0 == 0 })
          else { throw CropError.encoding }
          width = word(start)
          height = word(start + 4)
          _ = try AssetRaster.length(width, height)
          color = Int(bytes[start + 9])
          switch color {
          case 0, 3: channels = 1
          case 2: channels = 3
          case 4: channels = 2
          case 6: channels = 4
          default: throw CropError.encoding
          }
        case "PLTE":
          guard n > 0, n <= 768, n % 3 == 0 else { throw CropError.encoding }
          palette = Array(bytes[start..<end])
        case "tRNS":
          guard
            (color == 0 && n == 2) || (color == 2 && n == 6)
              || (color == 3 && n <= palette.count / 3)
          else { throw CropError.encoding }
          transparency = Array(bytes[start..<end])
        case "IDAT":
          compressed += bytes[start..<end]
        case "IEND":
          guard n == 0, end + 4 == bytes.count, !compressed.isEmpty else {
            throw CropError.encoding
          }
          return
        default:
          guard bytes[index + 4] & 32 != 0 else { throw CropError.encoding }
        }
        index = end + 4
      }
      throw CropError.encoding
    }
    private func paeth(_ left: UInt8, _ up: UInt8, _ corner: UInt8) -> UInt8 {
      let p = Int(left) + Int(up) - Int(corner)
      let a = abs(p - Int(left))
      let b = abs(p - Int(up))
      let c = abs(p - Int(corner))
      return a <= b && a <= c ? left : (b <= c ? up : corner)
    }
    func decode() throws -> AssetRaster {
      let stride = width * channels + 1
      var length = UInt(stride * height)
      var raw = [UInt8](repeating: 0, count: Int(length))
      let status = uncompress(&raw, &length, compressed, UInt(compressed.count))
      guard status == Z_OK, Int(length) == raw.count else { throw CropError.encoding }
      var pixels = [UInt8](repeating: 255, count: try AssetRaster.length(width, height))
      for y in 0..<height {
        try Task.checkCancellation()
        let row = y * stride
        for offset in 1..<stride {
          let i = row + offset
          let a: UInt8 = offset > channels ? raw[i - channels] : 0
          let b: UInt8 = y > 0 ? raw[i - stride] : 0
          let c: UInt8 = y > 0 && offset > channels ? raw[i - stride - channels] : 0
          switch raw[row] {
          case 0: break
          case 1: raw[i] &+= a
          case 2: raw[i] &+= b
          case 3: raw[i] &+= UInt8((Int(a) + Int(b)) / 2)
          case 4: raw[i] &+= paeth(a, b, c)
          default: throw CropError.encoding
          }
        }
        for x in 0..<width {
          let src = row + 1 + x * channels
          let dst = (y * width + x) * 4
          switch color {
          case 0, 4:
            for i in 0..<3 { pixels[dst + i] = raw[src] }
            if color == 4 {
              pixels[dst + 3] = raw[src + 1]
            } else if !transparency.isEmpty, transparency[0] == 0, transparency[1] == raw[src] {
              pixels[dst + 3] = 0
            }
          case 3:
            let index = Int(raw[src])
            guard index < palette.count / 3 else { throw CropError.encoding }
            for i in 0..<3 { pixels[dst + i] = palette[3 * index + i] }
            if index < transparency.count { pixels[dst + 3] = transparency[index] }
          default:
            for i in 0..<channels { pixels[dst + i] = raw[src + i] }
            if !transparency.isEmpty,
              (0..<3).allSatisfy({
                transparency[$0 * 2] == 0 && transparency[$0 * 2 + 1] == raw[src + $0]
              })
            {
              pixels[dst + 3] = 0
            }
          }
        }
      }
      return try AssetRaster(width: width, height: height, pixels: pixels)
    }
  }

  extension AssetRaster {
    public init(encoded: Data) throws { self = try CropPNG(encoded).decode() }
  }
#endif

extension ImageCropProvider {
  /// Load before exposing controls. Both file and embedded image references
  /// work offline, while HTTP errors are surfaced before decoding.
  public func createCropper(src: URL, options: CropSession.Options = .init()) async throws
    -> CropController
  {
    let bytes: Data
    switch src.scheme?.lowercased() {
    case "file": bytes = try Data(contentsOf: src, options: .mappedIfSafe)
    case "data":
      let parts = src.absoluteString.split(separator: ",", maxSplits: 1)
      guard parts.count == 2, parts[0].lowercased().hasPrefix("data:image/"),
        parts[0].lowercased().hasSuffix(";base64"), let payload = parts[1].removingPercentEncoding,
        let decoded = Data(base64Encoded: payload)
      else { throw CropError.encoding }
      bytes = decoded
    case "http", "https":
      let (data, response) = try await URLSession.shared.data(from: src)
      guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode)
      else { throw URLError(.badServerResponse) }
      bytes = data
    default: throw URLError(.unsupportedURL)
    }
    try Task.checkCancellation()
    guard bytes.count <= 128 * 1024 * 1024 else { throw CropError.dimensions }
    let session = try makeCropper(AssetRaster(encoded: bytes), options: options)
    try Task.checkCancellation()
    return await CropController(session)
  }
}

/// Reference semantics match a mounted cropper: destruction invalidates every
/// handle to the instance and releases the decoded image.
@MainActor @Observable public final class CropController {
  public fileprivate(set) var session: CropSession
  public init(_ session: CropSession) { self.session = session }
  public var destroyed: Bool { session.source == nil }
  public func getCropData() throws -> CropSession.Transform {
    guard !destroyed else { throw CropError.destroyed }
    return session.data
  }
  public func setCropData(_ data: CropSession.Transform) throws { try session.set(data) }
  public func rotate(_ degrees: Double) throws { try session.rotate(degrees) }
  public func zoom(_ ratio: Double) throws { try session.zoom(ratio) }
  public func reset() throws {
    guard !destroyed else { throw CropError.destroyed }
    session.reset()
  }
  public func destroy() { session.destroy() }
  public func getCroppedCanvas(_ output: CropSession.Output = .init()) throws -> AssetRaster {
    try session.render(output)
  }

  /// Frame of the initial canvas in its available host bounds. View mode 3
  /// covers both axes, mode 2 contains both, mode 1 constrains the crop only.
  public func canvas(in bounds: CGSize) throws -> CGRect {
    guard let source = session.source else { throw CropError.destroyed }
    guard bounds.width.isFinite, bounds.height.isFinite, bounds.width > 0, bounds.height > 0 else {
      throw CropError.dimensions
    }
    let x = bounds.width / Double(source.width)
    let y = bounds.height / Double(source.height)
    let scale = session.config.mode == .cover ? max(x, y) : min(x, y)
    let width = Double(source.width) * scale
    let height = Double(source.height) * scale
    return CGRect(
      x: (bounds.width - width) / 2, y: (bounds.height - height) / 2, width: width, height: height)
  }
  /// Convert a user selection from viewport points to source pixels.
  public func select(_ selection: CGRect, in bounds: CGSize) throws {
    let frame = try canvas(in: bounds)
    let visible = frame.intersection(CGRect(origin: .zero, size: bounds))
    let selected =
      session.config.mode == .unrestricted ? selection : selection.intersection(visible)
    guard let source = session.source, !selected.isNull, !selected.isEmpty else {
      throw CropError.dimensions
    }
    let scale = Double(source.width) / frame.width
    var next = session.data
    next.x = (selected.minX - frame.minX) * scale
    next.y = (selected.minY - frame.minY) * scale
    next.width = selected.width * scale
    next.height = selected.height * scale
    if let ratio = session.options.aspectRatio ?? (session.options.circular ? 1 : nil) {
      next.width = min(next.width, next.height * ratio)
      next.height = next.width / ratio
    }
    try session.set(next)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  /// Drag a free-form region on the source, then refine the transformed preview.
  public struct MoleculeCropRegion: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var draft: CGRect?
    @State private var errorText: String?
    let controller: CropController
    let apply: (CropSession) -> Void
    public init(_ controller: CropController, onApply: @escaping (CropSession) -> Void) {
      self.controller = controller
      apply = onApply
    }
    private func selection(in frame: CGRect, source: AssetRaster) -> CGRect {
      let data = controller.session.data
      let scale = frame.width / Double(source.width)
      return CGRect(
        x: frame.minX + data.x * scale, y: frame.minY + data.y * scale, width: data.width * scale,
        height: data.height * scale)
    }
    private func region(_ drag: DragGesture.Value) -> CGRect {
      CGRect(origin: drag.startLocation, size: drag.translation).standardized
    }
    private func backdrop() -> some View {
      let dark = theme.color("surfaceSecondary")
      let light = theme.color("surface")
      let cell = max(1, theme.spacing)
      return Canvas { context, size in
        for row in 0..<Int(ceil(size.height / cell)) {
          for column in 0..<Int(ceil(size.width / cell)) {
            let rect = CGRect(
              x: Double(column) * cell, y: Double(row) * cell, width: cell, height: cell)
            context.fill(Path(rect), with: .color((row + column) % 2 == 0 ? dark : light))
          }
        }
      }
    }
    public var body: some View {
      if let source = controller.session.source {
        VStack(spacing: theme.spacing) {
          GeometryReader { proxy in
            if let frame = try? controller.canvas(in: proxy.size), let image = try? source.image() {
              ZStack(alignment: .topLeading) {
                if controller.session.config.background { backdrop() }
                Image(decorative: image, scale: 1).resizable()
                  .frame(width: frame.width, height: frame.height).position(
                    x: frame.midX, y: frame.midY)
                Path(draft ?? selection(in: frame, source: source)).stroke(
                  theme.color("borderFocus"))
              }.frame(width: proxy.size.width, height: proxy.size.height).clipped()
                .contentShape(Rectangle())
                .gesture(
                  DragGesture().onChanged { draft = region($0) }.onEnded { value in
                    draft = nil
                    do {
                      try controller.select(region(value), in: proxy.size)
                      errorText = nil
                    } catch { errorText = t("imageCrop.invalid", defaultValue: "Invalid crop") }
                  }
                )
                .accessibilityLabel(t("imageCrop.region", defaultValue: "Crop region"))
                .accessibilityIdentifier("image-crop-region")
            }
          }
          if let errorText { Text(errorText).foregroundStyle(theme.color("error")) }
          MoleculeImageCropper(
            Binding(
              get: { controller.session },
              set: { if !controller.destroyed { controller.session = $0 } }), onApply: apply)
        }
      }
    }
  }
#endif

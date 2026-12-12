import Foundation
import MoleculeCore
import Observation

public enum AssetBonds {
  public static let gallery = Bond<any GalleryProvider>("gallery")
  public static let crop = Bond<any ImageCropProvider>("image-crop")
  public static let documents = Bond<any FilePickerProvider>("file-picker")
  public static let palette = Bond<any ColorPickerProvider>("color-picker")
}

public protocol GalleryProvider: Sendable {
  var name: String { get }
  @MainActor func makeGallery(
    _ items: [AssetGallery.Item], options: AssetGallery.Options,
    onClose: @escaping @MainActor () -> Void
  ) -> AssetGallery
}

/// A single presentation preserves its index across dismissal and re-opening.
@MainActor @Observable public final class AssetGallery {
  public struct Item: Sendable, Equatable {
    public let photo: GalleryPhoto
    public let thumbnail: GalleryImage?
    public let width, height: Int
    public init(_ photo: GalleryPhoto, width: Int, height: Int, thumbnail: GalleryImage? = nil) {
      self.photo = photo
      self.thumbnail = thumbnail
      self.width = max(1, width)
      self.height = max(1, height)
    }
  }
  public struct Options: Sendable {
    public var startIndex: Int
    public var thumbnails: Bool
    public var counter, zoomable: Bool?
    public init(
      startIndex: Int = 0, thumbnails: Bool = false, counter: Bool? = nil, zoomable: Bool? = nil
    ) {
      self.startIndex = startIndex
      self.thumbnails = thumbnails
      self.counter = counter
      self.zoomable = zoomable
    }
  }
  public let items: [Item]
  public let thumbnails, counter, zoomable: Bool
  public private(set) var viewer: PhotoViewer
  public private(set) var zoom: Double = 1
  private let onClose: @MainActor () -> Void
  public init(
    _ items: [Item], options: Options = .init(), onClose: @escaping @MainActor () -> Void = {}
  ) {
    self.items = items
    self.onClose = onClose
    thumbnails = options.thumbnails
    counter = options.counter ?? true
    zoomable = options.zoomable ?? true
    viewer = PhotoViewer(
      items.map(\.photo),
      initialIndex: items.indices.contains(options.startIndex) ? options.startIndex : 0)
  }
  public func open(_ index: Int? = nil) {
    guard !items.isEmpty else { return }
    let start = index.flatMap { items.indices.contains($0) ? $0 : nil } ?? viewer.index
    if start != viewer.index { zoom = 1 }
    viewer.sync(open: true, initialIndex: start)
  }
  public func close() {
    viewer.sync(open: false, initialIndex: viewer.index)
    zoom = 1
    onClose()
  }
  public func goTo(_ index: Int) {
    guard items.indices.contains(index) else { return }
    if viewer.open { open(index) } else { viewer = PhotoViewer(viewer.photos, initialIndex: index) }
  }
  public func next() { goTo(viewer.index + 1) }
  public func previous() { goTo(viewer.index - 1) }
  public func magnify(_ scale: Double) {
    guard zoomable, viewer.open, scale.isFinite else { return }
    zoom = max(1, min(8, scale))
  }
}

public struct PhotoSwipeGallery: GalleryProvider {
  public let name = "photoswipe"
  public let counter, zoomable: Bool
  public init(counter: Bool = true, zoomable: Bool = true) {
    self.counter = counter
    self.zoomable = zoomable
  }
  @MainActor public func makeGallery(
    _ items: [AssetGallery.Item], options: AssetGallery.Options = .init(),
    onClose: @escaping @MainActor () -> Void = {}
  ) -> AssetGallery {
    var effective = options
    effective.counter = options.counter ?? counter
    effective.zoomable = options.zoomable ?? zoomable
    return AssetGallery(items, options: effective, onClose: onClose)
  }
}

public struct FilePickerOptions: Sendable {
  public var selection: FileSelection
  public var includeRejected: Bool
  public init(accept: String? = nil, multiple: Bool = false, includeRejected: Bool = false) {
    selection = FileSelection(accept: accept, multiple: multiple)
    self.includeRejected = includeRejected
  }
  public var chooserTypes: [String] {
    let tokens = selection.tokens
    guard !tokens.isEmpty,
      tokens.allSatisfy({ token in
        ["audio/*", "image/*", "text/*", "video/*"].contains(token)
          || token.wholeMatch(of: #/[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*/#) != nil
      })
    else { return ["*/*"] }
    return tokens
  }
  public func resolve(_ files: [SelectedFile]) -> [SelectedFile] {
    if selection.disabled { return [] }
    return includeRejected ? files : selection.filter(files).accepted
  }
}

public protocol FilePickerProvider: Sendable {
  @MainActor func pick(_ options: FilePickerOptions) async throws -> [SelectedFile]
}

/// Adapts the host's document chooser, requesting app-cache copies and deferring byte reads.
public struct ExpoDocumentPicker: FilePickerProvider {
  public struct Request: Sendable, Equatable {
    public let types: [String]
    public let multiple: Bool
    public let copyToCacheDirectory = true
  }
  public struct Asset: Sendable {
    public let uri: URL
    public let name, mimeType: String
    public let size: Int?
    public init(_ uri: URL, name: String, mimeType: String = "", size: Int? = nil) {
      self.uri = uri
      self.name = name
      self.mimeType = mimeType
      self.size = size
    }
    public var multipartType: String { mimeType.isEmpty ? "application/octet-stream" : mimeType }
    public func selected() throws -> SelectedFile {
      guard uri.isFileURL else { throw UploadError.invalidType }
      let length: Int
      if let size, size >= 0 {
        length = size
      } else {
        let metadata = try uri.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard metadata.isRegularFile == true, let bytes = metadata.fileSize, bytes >= 0 else {
          throw UploadError.invalidSize
        }
        length = bytes
      }
      return SelectedFile(name: name, type: mimeType, size: length) { try Data(contentsOf: uri) }
    }
  }
  private let choose: @MainActor @Sendable (Request) async throws -> [Asset]?
  public init(choose: @escaping @MainActor @Sendable (Request) async throws -> [Asset]?) {
    self.choose = choose
  }
  @MainActor public func pick(_ options: FilePickerOptions) async throws -> [SelectedFile] {
    guard !options.selection.disabled,
      let assets = try await choose(
        .init(types: options.chooserTypes, multiple: options.selection.multiple))
    else { return [] }
    return options.resolve(try assets.map { try $0.selected() })
  }
}

extension SelectedFile {
  @discardableResult public func append(to queue: UploadQueue) async throws -> UUID {
    try await queue.add(
      name: name, type: type.isEmpty ? "application/octet-stream" : type, data: data())
  }
}

public protocol ColorPickerProvider: Sendable {
  var name: String { get }
  @MainActor func makePicker(
    _ options: PaletteSession.Options, onChange: @escaping @MainActor (String) -> Void
  ) -> PaletteSession
}

@MainActor @Observable public final class PaletteSession {
  public enum Format: String, CaseIterable, Sendable { case hex, rgb, hsl }
  public struct Options: Sendable {
    public var value: String
    public var format: Format?
    public var presets: [String]
    public var showAlpha, showInput: Bool
    public init(
      value: String = "#000000", format: Format? = nil, presets: [String] = [],
      showAlpha: Bool = false, showInput: Bool = true
    ) {
      self.value = value
      self.format = format
      self.presets = presets
      self.showAlpha = showAlpha
      self.showInput = showInput
    }
  }
  public let options: Options
  public private(set) var format: Format
  public private(set) var value: String
  public private(set) var color: PickerColor
  public private(set) var alpha: Double = 1
  private var onChange: (@MainActor (String) -> Void)?
  public var destroyed: Bool { onChange == nil }
  public init(
    _ options: Options = .init(), onChange: @escaping @MainActor (String) -> Void = { _ in }
  ) {
    self.options = options
    self.onChange = onChange
    format = options.format ?? .hex
    value = options.value
    color = PickerColor(0, 0, 0)
    parse(options.value)
  }
  private func parse(_ raw: String) {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let rgb = PickerColor(hex: text) {
      color = rgb
      alpha = 1
      return
    }
    if text.hasPrefix("#"), text.count == 9, let rgb = PickerColor(hex: String(text.prefix(7))),
      let a = UInt8(text.suffix(2), radix: 16)
    {
      color = rgb
      alpha = Double(a) / 255
      return
    }
    guard let start = text.firstIndex(of: "("), text.last == ")" else { return }
    let function = String(text[..<start])
    let pieces = text[text.index(after: start)...].dropLast().split(separator: ",")
    let numbers = pieces.compactMap {
      Double(
        $0.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "%"))))
    }
    guard numbers.count == pieces.count, [3, 4].contains(numbers.count),
      numbers.allSatisfy(\.isFinite)
    else { return }
    if function == "rgb" || function == "rgba" {
      func component(_ n: Double) -> UInt8 { UInt8(min(255, max(0, n)).rounded()) }
      color = PickerColor(component(numbers[0]), component(numbers[1]), component(numbers[2]))
    } else if function == "hsl" || function == "hsla" {
      let s = min(1, max(0, numbers[1] / 100))
      let l = min(1, max(0, numbers[2] / 100))
      let v = l + s * min(l, 1 - l)
      color = PickerColor(h: numbers[0], s: v > 0 ? 2 * (1 - l / v) : 0, v: v)
    } else {
      return
    }
    alpha = numbers.count == 4 ? min(1, max(0, numbers[3])) : 1
  }
  public func setValue(_ raw: String) {
    guard !destroyed else { return }
    value = raw
    parse(raw)
    onChange?(raw)
  }
  public func setFormat(_ format: Format) { if !destroyed { self.format = format } }
  public func update(_ rgb: PickerColor, alpha: Double = 1) {
    guard !destroyed else { return }
    let a = options.showAlpha && alpha.isFinite ? min(1, max(0, alpha)) : 1
    let hasAlpha = a < 1
    let suffix = hasAlpha ? ", " + String(a) + ")" : ")"
    let output: String
    switch format {
    case .hex: output = rgb.hex + (hasAlpha ? String(format: "%02x", Int((a * 255).rounded())) : "")
    case .rgb: output = (hasAlpha ? "rgba(" : "rgb(") + "\(rgb.r), \(rgb.g), \(rgb.b)" + suffix
    case .hsl:
      let hsv = rgb.hsv
      let l = hsv.v * (1 - hsv.s / 2)
      let s = l > 0 && l < 1 ? (hsv.v - l) / min(l, 1 - l) : 0
      output =
        (hasAlpha ? "hsla(" : "hsl(")
        + "\(Int(hsv.h.rounded())%360), \(Int((100*s).rounded()))%, \(Int((100*l).rounded()))%"
        + suffix
    }
    color = rgb
    self.alpha = a
    value = output
    onChange?(output)
  }
  public func destroy() { onChange = nil }
}

public struct DefaultPalette: ColorPickerProvider {
  public let name = "default"
  public let format: PaletteSession.Format
  public init(format: PaletteSession.Format = .hex) { self.format = format }
  @MainActor public func makePicker(
    _ options: PaletteSession.Options = .init(),
    onChange: @escaping @MainActor (String) -> Void = { _ in }
  ) -> PaletteSession {
    var effective = options
    effective.format = options.format ?? format
    return PaletteSession(effective, onChange: onChange)
  }
}

public enum CropError: Error, Equatable { case dimensions, invalidTransform, destroyed, encoding }

/// Top-left origin, row-major, unpremultiplied RGBA8 pixels.
public struct AssetRaster: Sendable, Equatable {
  public let width, height: Int
  public let pixels: [UInt8]
  static func length(_ width: Int, _ height: Int) throws -> Int {
    guard width > 0, height > 0, width <= 64_000_000 / height else { throw CropError.dimensions }
    return width * height * 4
  }
  public init(width: Int, height: Int, pixels: [UInt8]) throws {
    guard pixels.count == (try Self.length(width, height)) else { throw CropError.dimensions }
    self.width = width
    self.height = height
    self.pixels = pixels
  }
}

public protocol ImageCropProvider: Sendable {
  var name: String { get }
  func makeCropper(_ source: AssetRaster, options: CropSession.Options) throws -> CropSession
}

public struct RasterCropper: ImageCropProvider {
  public let name = "cropperjs"
  public enum Mode: Int, Sendable {
    case unrestricted = 0
    case bounded = 1
    case contain = 2
    case cover = 3
  }
  public let guides, background: Bool
  public let mode: Mode
  public init(mode: Mode = .bounded, guides: Bool = true, background: Bool = true) {
    self.mode = mode
    self.guides = guides
    self.background = background
  }
  public func makeCropper(_ source: AssetRaster, options: CropSession.Options = .init()) throws
    -> CropSession
  {
    try CropSession(source, options: options, config: self)
  }
}

public struct CropSession: Sendable {
  public struct Options: Sendable {
    public var aspectRatio: Double?
    public var minWidth, minHeight: Int
    public var maxWidth, maxHeight: Int?
    public var circular: Bool
    public var guides: Bool?
    public init(
      aspectRatio: Double? = nil, minWidth: Int = 1, minHeight: Int = 1, maxWidth: Int? = nil,
      maxHeight: Int? = nil, circular: Bool = false, guides: Bool? = nil
    ) {
      self.aspectRatio = aspectRatio
      self.minWidth = minWidth
      self.minHeight = minHeight
      self.maxWidth = maxWidth
      self.maxHeight = maxHeight
      self.circular = circular
      self.guides = guides
    }
  }
  public struct Transform: Sendable, Equatable {
    public var x, y, width, height, rotation, scaleX, scaleY: Double
    public init(
      x: Double, y: Double, width: Double, height: Double, rotation: Double = 0, scaleX: Double = 1,
      scaleY: Double = 1
    ) {
      self.x = x
      self.y = y
      self.width = width
      self.height = height
      self.rotation = rotation
      self.scaleX = scaleX
      self.scaleY = scaleY
    }
  }
  public struct Output: Sendable {
    public var width, height: Int?
    public var fill: PickerColor?
    public var quality: Double
    public init(
      width: Int? = nil, height: Int? = nil, fill: PickerColor? = nil, quality: Double = 1
    ) {
      self.width = width
      self.height = height
      self.fill = fill
      self.quality = quality
    }
  }
  public let options: Options
  public let config: RasterCropper
  public let initial: Transform
  public private(set) var data: Transform
  public private(set) var source: AssetRaster?
  public var guides: Bool { options.guides ?? config.guides }
  public init(_ source: AssetRaster, options: Options = .init(), config: RasterCropper = .init())
    throws
  {
    guard options.minWidth > 0, options.minHeight > 0,
      (options.maxWidth ?? Int.max) >= options.minWidth,
      (options.maxHeight ?? Int.max) >= options.minHeight
    else { throw CropError.dimensions }
    self.source = source
    self.options = options
    self.config = config
    let w = Double(source.width)
    let h = Double(source.height)
    let aspect = options.aspectRatio ?? (options.circular ? 1 : w / h)
    guard aspect.isFinite, aspect > 0 else { throw CropError.dimensions }
    let width = config.mode == .cover ? max(w, h * aspect) : min(w, h * aspect)
    let height = width / aspect
    guard width.isFinite, height.isFinite, width >= Double(options.minWidth),
      height >= Double(options.minHeight)
    else { throw CropError.dimensions }
    initial = Transform(x: (w - width) / 2, y: (h - height) / 2, width: width, height: height)
    data = initial
  }
  public mutating func set(_ transform: Transform) throws {
    guard let source else { throw CropError.destroyed }
    var value = transform
    guard
      [value.x, value.y, value.width, value.height, value.rotation, value.scaleX, value.scaleY]
        .allSatisfy(\.isFinite), value.scaleX != 0, value.scaleY != 0
    else { throw CropError.invalidTransform }
    if let ratio = options.aspectRatio {
      value.height = value.width / ratio
    } else if options.circular {
      value.height = value.width
    }
    guard value.width >= Double(options.minWidth), value.height >= Double(options.minHeight),
      value.height.isFinite
    else { throw CropError.dimensions }
    if config.mode == .bounded || config.mode == .contain {
      let w = Double(source.width)
      let h = Double(source.height)
      guard value.width <= w, value.height <= h else { throw CropError.dimensions }
      value.x = min(max(0, value.x), w - value.width)
      value.y = min(max(0, value.y), h - value.height)
    }
    value.rotation = value.rotation.truncatingRemainder(dividingBy: 360)
    data = value
  }
  public var minimumFraction: Double {
    max(Double(options.minWidth) / initial.width, Double(options.minHeight) / initial.height)
  }
  public mutating func resize(fraction: Double) throws {
    guard fraction.isFinite, fraction >= minimumFraction, fraction <= 1 else {
      throw CropError.dimensions
    }
    var next = data
    next.width = initial.width * fraction
    next.height = initial.height * fraction
    next.x += (data.width - next.width) / 2
    next.y += (data.height - next.height) / 2
    try set(next)
  }
  public mutating func rotate(_ degrees: Double) throws {
    var next = data
    next.rotation += degrees
    try set(next)
  }
  public mutating func zoom(_ ratio: Double) throws {
    guard ratio.isFinite else { throw CropError.invalidTransform }
    let factor = ratio < 0 ? 1 / (1 - ratio) : 1 + ratio
    var next = data
    next.scaleX *= factor
    next.scaleY *= factor
    try set(next)
  }
  public mutating func reset() { data = initial }
  public mutating func destroy() { source = nil }
  /// Inverse map output pixel centers, preserving alpha or compositing over the requested fill.
  public func render(_ output: Output = .init()) throws -> AssetRaster {
    guard let source else { throw CropError.destroyed }
    let aspect = data.width / data.height
    let targetWidth =
      output.width.map(Double.init) ?? output.height.map { Double($0) * aspect } ?? data.width
    let targetHeight = output.height.map(Double.init) ?? targetWidth / aspect
    func size(_ value: Double, _ minimum: Int, _ maximum: Int?) throws -> Int {
      guard value.isFinite, value > 0, value < Double(Int.max) else { throw CropError.dimensions }
      return max(minimum, min(Int(value.rounded()), maximum ?? Int.max))
    }
    let width = try size(targetWidth, options.minWidth, options.maxWidth)
    let height = try size(targetHeight, options.minHeight, options.maxHeight)
    var pixels = [UInt8](repeating: 0, count: try AssetRaster.length(width, height))
    let theta = data.rotation * Double.pi / 180
    let c = cos(theta)
    let s = sin(theta)
    let midX = data.x + data.width / 2
    let midY = data.y + data.height / 2
    for y in 0..<height {
      try Task.checkCancellation()
      for x in 0..<width {
        let u = (Double(x) + 0.5) / Double(width) - 0.5
        let v = (Double(y) + 0.5) / Double(height) - 0.5
        let dx = u * data.width
        let dy = v * data.height
        let sx = midX + (c * dx + s * dy) / data.scaleX
        let sy = midY + (-s * dx + c * dy) / data.scaleY
        let dest = (y * width + x) * 4
        if let fill = output.fill {
          pixels[dest] = fill.r
          pixels[dest + 1] = fill.g
          pixels[dest + 2] = fill.b
          pixels[dest + 3] = 255
        }
        guard !options.circular || u * u + v * v <= 0.25, sx >= 0, sy >= 0,
          sx < Double(source.width), sy < Double(source.height)
        else { continue }
        let origin = (Int(sy) * source.width + Int(sx)) * 4
        if output.fill != nil {
          let alpha = Int(source.pixels[origin + 3])
          for component in 0..<3 {
            let foreground = Int(source.pixels[origin + component]) * alpha
            let background = Int(pixels[dest + component]) * (255 - alpha)
            pixels[dest + component] = UInt8((foreground + background + 127) / 255)
          }
        } else {
          for component in 0..<4 { pixels[dest + component] = source.pixels[origin + component] }
        }
      }
    }
    return try AssetRaster(width: width, height: height, pixels: pixels)
  }
}

#if canImport(SwiftUI)
  import ImageIO
  import SwiftUI
  import MoleculeUI
  import UniformTypeIdentifiers

  extension AssetRaster {
    /// Decode a still image into the same row order as the portable cropper.
    public init(encoded: Data) throws {
      guard let source = CGImageSourceCreateWithData(encoded as CFData, nil),
        let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
      else { throw CropError.encoding }
      let width = image.width
      let height = image.height
      var buffer = [UInt8](repeating: 0, count: try Self.length(width, height))
      try buffer.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
        guard
          let context = CGContext(
            data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
            bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { throw CropError.encoding }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
      }
      for i in stride(from: 0, to: buffer.count, by: 4) {
        let a = Int(buffer[i + 3])
        if a > 0 && a < 255 {
          for c in 0..<3 { buffer[i + c] = UInt8(clamping: (Int(buffer[i + c]) * 255 + a / 2) / a) }
        }
      }
      try self.init(width: width, height: height, pixels: buffer)
    }
    public func image() throws -> CGImage {
      guard let provider = CGDataProvider(data: Data(pixels) as CFData),
        let result = CGImage(
          width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue), provider: provider,
          decode: nil, shouldInterpolate: true, intent: .defaultIntent)
      else { throw CropError.encoding }
      return result
    }
  }
  extension CropSession {
    public func encoded(_ output: Output = .init(), type: UTType = .png) throws -> Data {
      let buffer = NSMutableData()
      guard output.quality.isFinite,
        let destination = CGImageDestinationCreateWithData(
          buffer as CFMutableData, type.identifier as CFString, 1, nil)
      else { throw CropError.encoding }
      let settings =
        [kCGImageDestinationLossyCompressionQuality: min(1, max(0, output.quality))] as CFDictionary
      CGImageDestinationAddImage(destination, try render(output).image(), settings)
      guard CGImageDestinationFinalize(destination) else { throw CropError.encoding }
      return buffer as Data
    }
  }

  public struct MoleculeImageCropper: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var session: CropSession
    @State private var preview: CGImage?
    @State private var errorText: String?
    private let onApply: (CropSession) -> Void
    public init(_ session: Binding<CropSession>, onApply: @escaping (CropSession) -> Void) {
      _session = session
      self.onApply = onApply
    }
    private func change(_ update: (inout CropSession) throws -> Void) {
      do {
        try update(&session)
        errorText = nil
      } catch { errorText = t("imageCrop.invalid", defaultValue: "Invalid crop") }
    }
    private func pan(_ drag: CGSize, frame: CGSize) {
      var next = session.data
      next.x -= drag.width * next.width / max(1, frame.width)
      next.y -= drag.height * next.height / max(1, frame.height)
      change { try $0.set(next) }
    }
    private var crop: some View {
      GeometryReader { proxy in
        ZStack {
          if session.config.background { theme.color("surfaceSecondary") }
          if let preview { Image(decorative: preview, scale: 1).resizable() }
          if session.guides {
            Path { path in
              for i in 1...2 {
                let x = proxy.size.width * Double(i) / 3
                let y = proxy.size.height * Double(i) / 3
                path.move(to: CGPoint(x: x, y: 0))
                path.addLine(to: CGPoint(x: x, y: proxy.size.height))
                path.move(to: CGPoint(x: 0, y: y))
                path.addLine(to: CGPoint(x: proxy.size.width, y: y))
              }
            }.stroke(theme.color("borderFocus"))
          }
        }.contentShape(Rectangle())
          .gesture(DragGesture().onEnded { pan($0.translation, frame: proxy.size) })
          .simultaneousGesture(
            MagnifyGesture().onEnded { gesture in
              change { try $0.zoom(gesture.magnification - 1) }
            })
      }.aspectRatio(session.data.width / session.data.height, contentMode: .fit)
        .task(id: session.data) {
          let snapshot = session
          let scale = min(1, 1024 / max(snapshot.data.width, snapshot.data.height))
          let target = max(1, Int(snapshot.data.width * scale))
          let task = Task.detached { try snapshot.render(.init(width: target)) }
          do {
            let result = try await withTaskCancellationHandler(
              operation: { try await task.value }, onCancel: { task.cancel() })
            try Task.checkCancellation()
            preview = try result.image()
            errorText = nil
          } catch is CancellationError { return } catch {
            preview = nil
            errorText = t("imageCrop.previewFailed", defaultValue: "Could not preview crop")
          }
        }
    }
    public var body: some View {
      if session.source != nil {
        VStack(spacing: theme.spacing) {
          crop
          if session.minimumFraction < 1 {
            Slider(
              value: Binding(
                get: { min(1, session.data.width / session.initial.width) },
                set: { fraction in change { try $0.resize(fraction: fraction) } }),
              in: session.minimumFraction...1
            )
            .accessibilityLabel(t("imageCrop.size", defaultValue: "Crop size"))
          }
          if let errorText { Text(errorText).foregroundStyle(theme.color("error")) }
          HStack(spacing: theme.spacing) {
            Button(t("imageCrop.rotate", defaultValue: "Rotate")) { change { try $0.rotate(90) } }
            Button(t("imageCrop.zoomIn", defaultValue: "Zoom in")) { change { try $0.zoom(0.25) } }
            Button(t("imageCrop.zoomOut", defaultValue: "Zoom out")) {
              change { try $0.zoom(-0.25) }
            }
            Button(t("imageCrop.reset", defaultValue: "Reset")) { session.reset() }
            Button(t("imageCrop.apply", defaultValue: "Apply")) { onApply(session) }
          }
        }.accessibilityIdentifier("image-crop")
      }
    }
  }

  public struct MoleculeAssetGallery: View {
    @Environment(\.moleculeTheme) private var theme
    let gallery: AssetGallery
    public init(_ gallery: AssetGallery) { self.gallery = gallery }
    private var navigation: some View {
      HStack(spacing: theme.spacing) {
        Button(t("lightbox.previous", defaultValue: "Previous")) { gallery.previous() }
          .disabled(gallery.viewer.index == 0).keyboardShortcut(.leftArrow, modifiers: [])
        if gallery.counter {
          Text(
            t(
              "lightbox.imageOfTotal",
              values: [
                "index": String(gallery.viewer.index + 1), "total": String(gallery.items.count),
              ], defaultValue: "Image {{index}} of {{total}}"))
        }
        Button(t("lightbox.next", defaultValue: "Next")) { gallery.next() }
          .disabled(gallery.viewer.index + 1 >= gallery.items.count).keyboardShortcut(
            .rightArrow, modifiers: [])
        Button(t("lightbox.close", defaultValue: "Close")) { gallery.close() }.keyboardShortcut(
          .cancelAction)
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let current = gallery.viewer.current {
          navigation
          ScrollView([.horizontal, .vertical]) {
            MoleculeImageGallery(GallerySelection([current]))
              .containerRelativeFrame(.horizontal) { width, _ in width * gallery.zoom }
              .gesture(
                MagnifyGesture().onEnded { gallery.magnify(gallery.zoom * $0.magnification) })
          }
          if let caption = current.caption { Text(caption).font(theme.captionFont) }
        }
        if gallery.thumbnails || !gallery.viewer.open {
          ScrollView(.horizontal) {
            HStack(spacing: theme.spacing) {
              ForEach(gallery.items.indices, id: \.self) { i in
                let item = gallery.items[i]
                Button {
                  gallery.open(i)
                } label: {
                  MoleculeImageGallery(
                    GallerySelection([
                      GalleryPhoto(item.thumbnail ?? item.photo.source, alt: item.photo.alt)
                    ])
                  )
                  .frame(width: theme.spacing * 10)
                }.accessibilityAddTraits(i == gallery.viewer.index ? .isSelected : [])
              }
            }
          }
        }
      }.accessibilityIdentifier("gallery")
    }
  }

  public struct MoleculeAssetFilePicker: View {
    @State private var presented = false
    private let options: FilePickerOptions
    private let completion: (Result<[SelectedFile], any Error>) -> Void
    public init(
      _ options: FilePickerOptions = .init(),
      completion: @escaping (Result<[SelectedFile], any Error>) -> Void
    ) {
      self.options = options
      self.completion = completion
    }
    private var types: [UTType] {
      let tokens = options.chooserTypes
      let matches = tokens.compactMap { token -> UTType? in
        switch token {
        case "image/*": return .image
        case "text/*": return .text
        case "video/*": return .movie
        case "audio/*": return .audio
        default: return UTType(mimeType: token)
        }
      }
      return matches.count == tokens.count ? matches : [.data]
    }
    public var body: some View {
      Button(t("filePicker.choose", defaultValue: "Choose files")) { presented = true }
        .disabled(options.selection.disabled)
        .fileImporter(
          isPresented: $presented, allowedContentTypes: types,
          allowsMultipleSelection: options.selection.multiple
        ) { result in
          Task { @MainActor in
            completion(
              Result { options.resolve(try result.get().map { try SelectedFile(local: $0) }) })
          }
        }
    }
  }

  public struct MoleculePalette: View {
    @Environment(\.moleculeTheme) private var theme
    private let picker: PaletteSession
    public init(_ picker: PaletteSession) { self.picker = picker }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Picker(
          t("colorPicker.format", defaultValue: "Format"),
          selection: Binding(get: { picker.format }, set: { picker.setFormat($0) })
        ) {
          ForEach(PaletteSession.Format.allCases, id: \.self) { format in
            Text(verbatim: format.rawValue.uppercased()).tag(format)
          }
        }
        if picker.options.showInput {
          MoleculeColorPicker(
            Binding(get: { picker.color }, set: { picker.update($0, alpha: picker.alpha) }))
          TextField(
            t("colorPicker.value", defaultValue: "Value"),
            text: Binding(get: { picker.value }, set: { picker.setValue($0) }))
        } else {
          ColorPicker(
            t("colorPicker.group", defaultValue: "Color picker"),
            selection: Binding(
              get: {
                Color(
                  red: Double(picker.color.r) / 255, green: Double(picker.color.g) / 255,
                  blue: Double(picker.color.b) / 255)
              },
              set: { chosen in
                let rgb = chosen.resolve(in: EnvironmentValues())
                func channel(_ component: Float) -> UInt8 {
                  UInt8((max(0, min(1, component)) * 255).rounded())
                }
                picker.update(
                  PickerColor(channel(rgb.red), channel(rgb.green), channel(rgb.blue)),
                  alpha: picker.alpha)
              }), supportsOpacity: false)
        }
        if picker.options.showAlpha {
          Slider(
            value: Binding(get: { picker.alpha }, set: { picker.update(picker.color, alpha: $0) }),
            in: 0...1
          )
          .accessibilityLabel(t("colorPicker.opacity", defaultValue: "Opacity"))
        }
        ScrollView(.horizontal) {
          HStack(spacing: theme.spacing) {
            ForEach(picker.options.presets.indices, id: \.self) { i in
              let preset = picker.options.presets[i]
              Button(preset) { picker.setValue(preset) }
            }
          }
        }
      }.disabled(picker.destroyed).accessibilityIdentifier("color-picker")
    }
  }
#endif

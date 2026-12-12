import Foundation
import MoleculeCore
import Observation

private func galleryText(
  _ pack: Translations?, _ key: String, _ fallback: String, _ values: [String: String] = [:]
) -> String {
  pack?.t(key, values: values, defaultValue: fallback)
    ?? t(key, values: values, defaultValue: fallback)
}

public struct SlideDeck: Equatable, Sendable {
  public var total: Int
  public var showArrows, showDots, pauseOnHover, loop: Bool
  public var autoplay: Duration
  public init(
    total: Int, showArrows: Bool = true, showDots: Bool = true, autoplay: Duration = .zero,
    pauseOnHover: Bool = true, loop: Bool = true
  ) {
    self.total = total
    self.showArrows = showArrows
    self.showDots = showDots
    self.autoplay = autoplay
    self.pauseOnHover = pauseOnHover
    self.loop = loop
  }
  public func index(_ requested: Int) -> Int? {
    guard total > 0 else { return nil }
    if !loop { return max(0, min(total - 1, requested)) }
    let remainder = requested % total
    return remainder < 0 ? total + remainder : remainder
  }
  public func delay(hovered: Bool) -> Duration? {
    guard total > 1, autoplay > .zero, !(hovered && pauseOnHover) else { return nil }
    return autoplay
  }
  public func dotLabel(at index: Int, translations: Translations? = nil) -> String {
    galleryText(
      translations, "carousel.goToSlide", "Go to slide {{index}}", ["index": String(index + 1)])
  }
}

public enum GalleryImage: Sendable, Equatable {
  case url(URL)
  case bytes(Data)
}
public struct GalleryPhoto: Sendable, Equatable {
  public var source: GalleryImage
  public var alt, caption: String?
  public init(_ source: GalleryImage, alt: String? = nil, caption: String? = nil) {
    self.source = source
    self.alt = alt
    self.caption = caption
  }
}
public struct GallerySelection: Sendable {
  public var photos: [GalleryPhoto]
  public var maxThumbnails: Int
  public init(_ photos: [GalleryPhoto], maxThumbnails: Int = 4) {
    self.photos = photos
    self.maxThumbnails = maxThumbnails
  }
  public var columns: Int { [1, 2, 3, 4, 5, 6, 12].last(where: { $0 <= maxThumbnails }) ?? 1 }
  public var visible: ArraySlice<GalleryPhoto> { photos.prefix(max(0, maxThumbnails)) }
  public var overflow: Int { photos.count - visible.count }
  public func label(_ index: Int, translations: Translations? = nil) -> String? {
    guard photos.indices.contains(index) else { return nil }
    return photos[index].alt
      ?? galleryText(
        translations, "imageGallery.alt.fallback", "Image {{number}}", ["number": String(index + 1)]
      )
  }
}

public struct PhotoViewer: Sendable {
  public var photos: [GalleryPhoto]
  public private(set) var open: Bool
  public private(set) var initialIndex: Int
  public private(set) var index: Int
  public init(_ photos: [GalleryPhoto], open: Bool = false, initialIndex: Int = 0) {
    self.photos = photos
    self.open = open
    self.initialIndex = initialIndex
    index = SlideDeck(total: photos.count).index(initialIndex) ?? 0
  }
  public var current: GalleryPhoto? { open && photos.indices.contains(index) ? photos[index] : nil }
  public mutating func sync(open: Bool, initialIndex: Int) {
    if open && (!self.open || self.initialIndex != initialIndex || !photos.indices.contains(index))
    {
      index = SlideDeck(total: photos.count).index(initialIndex) ?? 0
    }
    self.open = open
    self.initialIndex = initialIndex
  }
  @discardableResult public mutating func navigate(_ key: String) -> Int? {
    guard current != nil else { return nil }
    if key == "Escape" {
      open = false
      return nil
    }
    guard key == "ArrowLeft" || key == "ArrowRight" else { return nil }
    index = SlideDeck(total: photos.count).index(index + (key == "ArrowLeft" ? -1 : 1)) ?? 0
    return index
  }
  public func label(_ translations: Translations? = nil) -> String? {
    guard let current else { return nil }
    return current.alt
      ?? galleryText(
        translations, "lightbox.imageOfTotal", "Image {{index}} of {{total}}",
        ["index": String(index + 1), "total": String(photos.count)])
  }
}

/// Data is acquired lazily, after file type and size validation.
public struct SelectedFile: Sendable {
  public let name, type: String
  public let size: Int
  private let read: @Sendable () async throws -> Data
  public init(
    name: String, type: String, size: Int, read: @escaping @Sendable () async throws -> Data
  ) {
    self.name = name
    self.type = type
    self.size = size
    self.read = read
  }
  public init(name: String, type: String, data: Data) {
    self.init(name: name, type: type, size: data.count, read: { data })
  }
  public func data() async throws -> Data {
    let result = try await read()
    guard result.count == size else { throw UploadError.invalidSize }
    return result
  }
}
public struct FileSelection: Sendable {
  public var accept: String?
  public var multiple, disabled: Bool
  public var maxSize: Int?
  public init(
    accept: String? = nil, multiple: Bool = false, maxSize: Int? = nil, disabled: Bool = false
  ) {
    self.accept = accept
    self.multiple = multiple
    self.maxSize = maxSize
    self.disabled = disabled
  }
  public var tokens: [String] {
    (accept ?? "").lowercased().split(separator: ",").map {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }.filter { !$0.isEmpty }
  }
  public func filter(_ files: [SelectedFile], rejectBatch: Bool = false) -> (
    accepted: [SelectedFile], rejected: [SelectedFile]
  ) {
    guard !disabled else { return ([], []) }
    let filters = tokens
    var accepted = [SelectedFile]()
    var rejected = [SelectedFile]()
    for file in files {
      let mime = file.type.lowercased()
      let matches =
        filters.isEmpty
        || filters.contains { token in
          if token == "*" { return true }
          if token.hasPrefix(".") { return file.name.lowercased().hasSuffix(token) }
          if token == "*/*" { return mime.contains("/") }
          if token.hasSuffix("/*") { return mime.hasPrefix(token.dropLast()) }
          return token == mime
        }
      if !matches || file.size < 0 || file.size > (maxSize ?? Int.max) {
        rejected.append(file)
      } else if multiple || accepted.isEmpty {
        accepted.append(file)
      }
    }
    return (rejectBatch && !rejected.isEmpty ? [] : accepted, rejected)
  }
}

/// Default previews are owned Data values, released automatically when the slot clears.
@MainActor @Observable public final class GalleryEditor {
  public typealias Picker = @MainActor ([SelectedFile]) async throws -> [GalleryImage?]
  public enum Intent: Equatable, Sendable {
    case add(Int)
    case remove(Int)
  }
  public private(set) var slots: [GalleryImage?]
  public private(set) var removing: Int?
  public private(set) var error: (any Error)?
  public let maximum: Int
  private var generation: UInt = 0
  private let picker: Picker?
  private let changed: @MainActor ([GalleryImage?]) -> Void
  public init(
    _ slots: [GalleryImage?], maximum: Int = 24, picker: Picker? = nil,
    changed: @escaping @MainActor ([GalleryImage?]) -> Void = { _ in }
  ) {
    self.maximum = max(0, maximum)
    self.slots = Array(slots.prefix(max(0, maximum)))
    self.picker = picker
    self.changed = changed
  }
  public func sync(_ values: [GalleryImage?]) {
    let next = Array(values.prefix(maximum))
    if let removing, !next.indices.contains(removing) || next[removing] != slots[removing] {
      self.removing = nil
    }
    slots = next
  }
  public func select(_ index: Int) -> Intent? {
    guard slots.indices.contains(index) else { return nil }
    if slots[index] == nil { return .add(index) }
    removing = index
    return .remove(index)
  }
  public func cancelRemoval() { removing = nil }
  public func confirmRemoval() {
    guard let removing, slots.indices.contains(removing) else { return }
    slots[removing] = nil
    self.removing = nil
    changed(slots)
  }
  public func cancelPending() { generation &+= 1 }
  public func place(_ files: [SelectedFile], at slot: Int? = nil) async {
    let revision = generation
    error = nil
    if let slot, !slots.indices.contains(slot) || slots[slot] != nil { return }
    let batch = FileSelection(accept: "image/*", multiple: true).filter(files, rejectBatch: true)
    guard batch.rejected.isEmpty else {
      error = UploadError.invalidType
      return
    }
    let available = slot == nil ? slots.filter { $0 == nil }.count : 1
    guard available > 0, !batch.accepted.isEmpty else { return }
    do {
      var images: [GalleryImage?] = []
      if let picker {
        images = try await picker(batch.accepted)
      } else {
        for file in batch.accepted.prefix(available) {
          images.append(.bytes(try await file.data()))
          guard revision == generation, !Task.isCancelled else { return }
        }
      }
      guard revision == generation, !Task.isCancelled else { return }
      var next = slots
      if let slot {
        guard next.indices.contains(slot), next[slot] == nil else { return }
        next[slot] = images.first ?? nil
      } else {
        for image in images {
          guard let index = next.firstIndex(of: nil) else { break }
          next[index] = image
        }
      }
      slots = next
      changed(next)
    } catch { if revision == generation && !Task.isCancelled { self.error = error } }
  }
}

public struct FileSummary: Identifiable, Sendable {
  public enum Kind: String, Sendable, CaseIterable {
    case image, video, audio, document, archive, code, folder, other
    public var symbol: String {
      switch self {
      case .image: "photo"
      case .video: "video"
      case .audio: "waveform"
      case .document: "doc.text"
      case .archive: "archivebox"
      case .code: "chevron.left.forwardslash.chevron.right"
      case .folder: "folder"
      case .other: "doc"
      }
    }
    public func label(_ pack: Translations? = nil) -> String {
      let fallback =
        switch self {
        case .other: "File"
        case .image, .video, .audio, .code: rawValue.capitalized + " file"
        default: rawValue.capitalized
        }
      return galleryText(pack, "file-card.kind." + rawValue, fallback)
    }
  }
  public enum Layout: Sendable { case grid, row }
  public let id: String
  public var name: String
  public var size: Double
  public var kind: Kind
  public var modifiedAt: TransactionLedger.Timestamp?
  public var thumbnail: GalleryImage?
  public init(
    id: String, name: String, size: Double, kind: Kind,
    modifiedAt: TransactionLedger.Timestamp? = nil, thumbnail: GalleryImage? = nil
  ) {
    self.id = id
    self.name = name
    self.size = size
    self.kind = kind
    self.modifiedAt = modifiedAt
    self.thumbnail = thumbnail
  }
  public func label(_ pack: Translations? = nil) -> String {
    galleryText(
      pack, "file-card.aria.root", "{{name}}, {{kind}}", ["name": name, "kind": kind.label(pack)])
  }
  public static func sizeParts(_ bytes: Double) -> (number: String, unit: String) {
    guard bytes.isFinite, bytes >= 0 else { return ("0", "B") }
    let units = ["B", "KB", "MB", "GB", "TB", "PB"]
    var magnitude = bytes
    var index = 0
    while magnitude >= 1024 && index < units.count - 1 {
      index += 1
      magnitude /= 1024
    }
    if magnitude >= 100 || index == 0 {
      return (TrendMetric(magnitude.rounded(), suffix: "").amount, units[index])
    }
    let tie = magnitude.truncatingRemainder(dividingBy: 0.5) == 0.25
    let label = String(format: "%.1f", tie ? magnitude.nextUp : magnitude)
    return (label.hasSuffix(".0") ? String(label.dropLast(2)) : label, units[index])
  }
  public func sizeLabel(_ pack: Translations? = nil) -> String? {
    guard kind != .folder else { return nil }
    let parts = Self.sizeParts(size)
    return galleryText(
      pack, "file-card.size." + parts.unit.lowercased(), "{{n}} " + parts.unit, ["n": parts.number])
  }
  public func modified(now: Date = Date(), translations: Translations? = nil) -> String? {
    guard let modifiedAt else { return nil }
    guard let date = modifiedAt.date else {
      if case .text(let source) = modifiedAt { return source }
      return nil
    }
    let elapsed = now.timeIntervalSince(date)
    guard elapsed.isFinite else { return nil }
    if elapsed < 60 { return galleryText(translations, "file-card.modified.just-now", "just now") }
    let units: [(String, Double, Double, String, String)] = [
      ("minute", 60, 3600, "1 min ago", "{{count}} min ago"),
      ("hour", 3600, 86400, "1 hr ago", "{{count}} hr ago"),
      ("day", 86400, 604800, "yesterday", "{{count}} days ago"),
      ("week", 604800, 2_592_000, "1 wk ago", "{{count}} wk ago"),
      ("month", 2_592_000, 31_536_000, "1 mo ago", "{{count}} mo ago"),
    ]
    for (unit, divisor, upper, one, other) in units where elapsed < upper {
      let n = Int(elapsed / divisor)
      return galleryText(
        translations, "file-card.modified." + unit + (n == 1 ? "-one" : "-other"),
        n == 1 ? one : other, ["count": String(n)])
    }
    return String(ISO8601DateFormatter().string(from: date).prefix(10))
  }
}

public struct SlidePreview: Sendable {
  public enum Aspect: String, Sendable, CaseIterable {
    case wide = "16/9"
    case standard = "4/3"
    case square = "1/1"
    public var ratio: Double {
      switch self {
      case .wide: 16.0 / 9
      case .standard: 4.0 / 3
      case .square: 1
      }
    }
  }
  public var index: Int
  public var active: Bool
  public var aspect: Aspect
  public var width: Double
  public init(_ index: Int, active: Bool = false, aspect: Aspect = .wide, width: Double = 160) {
    self.index = index
    self.active = active
    self.aspect = aspect
    self.width = width.isFinite ? max(0, width) : 0
  }
  public var height: Double { width / aspect.ratio }
  public func label(_ pack: Translations? = nil) -> String {
    galleryText(pack, "slideThumbnail.label", "Slide {{index}}", ["index": String(index)])
  }
}

public struct ListOrder: Sendable {
  public enum Move: Int, Sendable, CaseIterable {
    case up = -1
    case down = 1
  }
  public private(set) var ids: [String]
  public init(_ ids: [String]) { self.ids = ids }
  public func position(_ id: String, translations: Translations? = nil) -> String? {
    guard let index = ids.firstIndex(of: id) else { return nil }
    return galleryText(
      translations, "reorderableList.position", "Item {{index}} of {{total}}",
      ["index": String(index + 1), "total": String(ids.count)])
  }
  public func neighbor(_ id: String, _ move: Move) -> String? {
    guard let i = ids.firstIndex(of: id), ids.indices.contains(i + move.rawValue) else {
      return nil
    }
    return ids[i + move.rawValue]
  }
  public func focus(after move: Move, id: String) -> Move {
    neighbor(id, move) != nil ? move : move == .up ? .down : .up
  }
  @discardableResult public mutating func move(_ id: String, over target: String) -> Bool {
    guard id != target, let from = ids.firstIndex(of: id), let to = ids.firstIndex(of: target),
      Set(ids).count == ids.count
    else { return false }
    ids.insert(ids.remove(at: from), at: to)
    return true
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI
  import UniformTypeIdentifiers
  #if os(macOS)
    import AppKit
  #elseif os(iOS)
    import UIKit
  #endif

  public struct MoleculeCarousel<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var hovered = false
    @State private var paused = false
    @State private var position = 0
    private let deck: SlideDeck
    private let selection: Binding<Int>?
    private let changed: (Int) -> Void
    private let slide: (Int) -> Content
    public init(
      _ deck: SlideDeck, selection: Binding<Int>? = nil,
      changed: @escaping (Int) -> Void = { _ in }, @ViewBuilder slide: @escaping (Int) -> Content
    ) {
      self.deck = deck
      self.selection = selection
      self.changed = changed
      self.slide = slide
    }
    private func select(_ requested: Int) {
      guard let i = deck.index(requested) else { return }
      if let selection { selection.wrappedValue = i } else { position = i }
      changed(i)
    }
    public var body: some View {
      if let i = deck.index(selection?.wrappedValue ?? position) {
        let delay = paused ? nil : deck.delay(hovered: hovered)
        VStack(spacing: theme.spacing) {
          slide(i).id(i).accessibilityIdentifier("carousel-slide")
          if deck.total > 1 {
            HStack(spacing: theme.spacing) {
              if deck.showArrows {
                Button {
                  select(i - 1)
                } label: {
                  Image(systemName: "chevron.backward")
                }
                .accessibilityLabel(t("carousel.previous", defaultValue: "Previous"))
                .disabled(!deck.loop && i == 0)
              }
              if deck.showDots {
                ScrollView(.horizontal) {
                  HStack(spacing: theme.spacing) {
                    ForEach(0..<deck.total, id: \.self) { index in
                      Button {
                        select(index)
                      } label: {
                        Image(systemName: i == index ? "circle.fill" : "circle")
                          .padding(theme.spacing)
                      }.buttonStyle(.plain)
                        .accessibilityLabel(deck.dotLabel(at: index))
                        .accessibilityAddTraits(i == index ? .isSelected : [])
                        .accessibilityIdentifier("carousel-dot")
                    }
                  }
                }
              }
              if deck.showArrows {
                Button {
                  select(i + 1)
                } label: {
                  Image(systemName: "chevron.forward")
                }
                .accessibilityLabel(t("carousel.next", defaultValue: "Next"))
                .disabled(!deck.loop && i == deck.total - 1)
              }
              if deck.autoplay > .zero {
                Button {
                  paused.toggle()
                } label: {
                  Image(systemName: paused ? "play" : "pause")
                }
                .accessibilityLabel(
                  paused
                    ? t("carousel.play", defaultValue: "Play")
                    : t("carousel.pause", defaultValue: "Pause"))
              }
            }.tint(theme.color("primary"))
          }
        }.onHover { hovered = $0 }
          .task(id: TimerKey(position: i, delay: delay, deck: deck)) {
            guard let delay, deck.index(i + 1) != i else { return }
            do { try await Task.sleep(for: delay) } catch { return }
            if !Task.isCancelled { select(i + 1) }
          }
      }
    }
    private struct TimerKey: Equatable {
      let position: Int
      let delay: Duration?
      let deck: SlideDeck
    }
  }

  private struct GalleryPicture: View {
    @Environment(\.moleculeTheme) private var theme
    let source: GalleryImage
    let alt: String
    var ratio: Double?
    @ViewBuilder private var picture: some View {
      switch source {
      case .url(let url):
        AsyncImage(url: url) { phase in
          if let image = phase.image {
            image.resizable()
          } else if phase.error != nil {
            Image(systemName: "photo.badge.exclamationmark")
          } else {
            ProgressView()
          }
        }
      case .bytes(let data):
        #if os(macOS)
          if let image = NSImage(data: data) {
            Image(nsImage: image).resizable()
          } else {
            Image(systemName: "photo.badge.exclamationmark")
          }
        #elseif os(iOS)
          if let image = UIImage(data: data) {
            Image(uiImage: image).resizable()
          } else {
            Image(systemName: "photo.badge.exclamationmark")
          }
        #endif
      }
    }
    var body: some View {
      Group {
        if let ratio {
          Rectangle().fill(theme.color("surfaceSecondary")).aspectRatio(ratio, contentMode: .fit)
            .overlay { picture.scaledToFill() }.clipped()
        } else {
          picture.scaledToFit()
        }
      }.accessibilityElement(children: .ignore).accessibilityLabel(alt)
    }
  }

  public struct MoleculeImageGallery: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var internalIndex = 0
    private let gallery: GallerySelection
    private let selection: Binding<Int>?
    private let changed: (Int) -> Void
    public init(
      _ gallery: GallerySelection, selection: Binding<Int>? = nil,
      changed: @escaping (Int) -> Void = { _ in }
    ) {
      self.gallery = gallery
      self.selection = selection
      self.changed = changed
    }
    public var body: some View {
      if let i = SlideDeck(total: gallery.photos.count, loop: false).index(
        selection?.wrappedValue ?? internalIndex)
      {
        VStack(spacing: theme.spacing) {
          GalleryPicture(
            source: gallery.photos[i].source, alt: gallery.label(i) ?? "",
            ratio: SlidePreview.Aspect.standard.ratio
          )
          .clipShape(RoundedRectangle(cornerRadius: theme.radius))
          if gallery.photos.count > 1 {
            LazyVGrid(
              columns: Array(
                repeating: GridItem(.flexible(), spacing: theme.spacing), count: gallery.columns),
              spacing: theme.spacing
            ) {
              ForEach(gallery.visible.indices, id: \.self) { index in
                Button {
                  if let selection { selection.wrappedValue = index } else { internalIndex = index }
                  changed(index)
                } label: {
                  GalleryPicture(
                    source: gallery.photos[index].source, alt: gallery.label(index) ?? "", ratio: 1
                  )
                  .clipShape(RoundedRectangle(cornerRadius: theme.radius))
                  .overlay {
                    RoundedRectangle(cornerRadius: theme.radius).strokeBorder(
                      theme.color(index == i ? "primary" : "border"))
                  }
                }.buttonStyle(.plain).accessibilityAddTraits(index == i ? .isSelected : [])
              }
              if gallery.overflow > 0 {
                Text(
                  galleryText(
                    nil, "imageGallery.overflow.more", "+{{count}}",
                    ["count": String(gallery.overflow)])
                )
                .font(theme.headingFont)
              }
            }
          }
        }
      }
    }
  }

  public struct MoleculePhotoLightbox: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var viewer: PhotoViewer
    private let onClose: () -> Void
    private let onChange: (Int) -> Void
    public init(
      _ viewer: Binding<PhotoViewer>, onClose: @escaping () -> Void = {},
      onChange: @escaping (Int) -> Void = { _ in }
    ) {
      self._viewer = viewer
      self.onClose = onClose
      self.onChange = onChange
    }
    private func navigate(_ key: String) {
      if let i = viewer.navigate(key) { onChange(i) }
    }
    public var body: some View {
      Spacer().frame(width: 0, height: 0).sheet(
        isPresented: Binding(
          get: { viewer.current != nil }, set: { if !$0 { navigate("Escape") } }),
        onDismiss: onClose
      ) {
        if let current = viewer.current {
          VStack(spacing: theme.spacing) {
            HStack {
              Text(verbatim: "\(viewer.index + 1) / \(viewer.photos.count)").accessibilityLabel(
                viewer.label() ?? "")
              Spacer()
              Button {
                navigate("Escape")
              } label: {
                Image(systemName: "xmark")
              }
              .keyboardShortcut(.cancelAction).accessibilityLabel(
                t("lightbox.close", defaultValue: "Close"))
            }
            HStack {
              if viewer.photos.count > 1 {
                Button {
                  navigate("ArrowLeft")
                } label: {
                  Image(systemName: "chevron.left")
                }
                .keyboardShortcut(.leftArrow, modifiers: [])
                .accessibilityLabel(t("lightbox.previous", defaultValue: "Previous"))
              }
              GalleryPicture(
                source: current.source,
                alt: current.alt
                  ?? galleryText(
                    nil, "lightbox.image", "Image {{index}}", ["index": String(viewer.index + 1)])
              )
              .frame(maxWidth: .infinity, maxHeight: .infinity)
              if viewer.photos.count > 1 {
                Button {
                  navigate("ArrowRight")
                } label: {
                  Image(systemName: "chevron.right")
                }
                .keyboardShortcut(.rightArrow, modifiers: [])
                .accessibilityLabel(t("lightbox.next", defaultValue: "Next"))
              }
            }
            if let caption = current.caption { Text(caption).font(theme.captionFont) }
          }.padding(theme.spacing).tint(theme.color("primary"))
        }
      }
    }
  }

  extension SelectedFile {
    public init(local url: URL) throws {
      guard url.isFileURL else { throw UploadError.invalidType }
      let scoped = url.startAccessingSecurityScopedResource()
      defer { if scoped { url.stopAccessingSecurityScopedResource() } }
      let values = try url.resourceValues(forKeys: [
        .fileSizeKey, .contentTypeKey, .isRegularFileKey,
      ])
      guard values.isRegularFile == true, let size = values.fileSize else {
        throw UploadError.invalidType
      }
      let mime =
        values.contentType?.preferredMIMEType ?? UTType(filenameExtension: url.pathExtension)?
        .preferredMIMEType ?? "application/octet-stream"
      self.init(name: url.lastPathComponent, type: mime, size: size) {
        let granted = url.startAccessingSecurityScopedResource()
        defer { if granted { url.stopAccessingSecurityScopedResource() } }
        return try Data(contentsOf: url)
      }
    }
  }

  public struct MoleculeFileDropzone: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var picking = false
    @State private var hovering = false
    private let policy: FileSelection
    private let rejectBatch: Bool
    private let onRejected: ([SelectedFile]) -> Void
    private let onFiles: ([SelectedFile]) -> Void
    private let onError: (any Error) -> Void
    private let content: AnyView?
    public init(
      _ policy: FileSelection = FileSelection(), rejectBatch: Bool = false, content: AnyView? = nil,
      onRejected: @escaping ([SelectedFile]) -> Void = { _ in },
      onError: @escaping (any Error) -> Void = { _ in }, onFiles: @escaping ([SelectedFile]) -> Void
    ) {
      self.policy = policy
      self.rejectBatch = rejectBatch
      self.onFiles = onFiles
      self.onRejected = onRejected
      self.onError = onError
      self.content = content
    }
    private var allowed: [UTType] {
      let types = policy.tokens.compactMap { token -> UTType? in
        if token.hasPrefix(".") { return UTType(filenameExtension: String(token.dropFirst())) }
        switch token {
        case "image/*": return .image
        case "video/*": return .movie
        case "audio/*": return .audio
        case "text/*": return .text
        default: return UTType(mimeType: token)
        }
      }
      return types.isEmpty || types.count != policy.tokens.count ? [.data] : types
    }
    private func receive(_ urls: [URL]) {
      guard !policy.disabled else { return }
      do {
        let result = policy.filter(
          try urls.map { try SelectedFile(local: $0) }, rejectBatch: rejectBatch)
        if !result.rejected.isEmpty { onRejected(result.rejected) }
        if !result.accepted.isEmpty { onFiles(result.accepted) }
      } catch { onError(error) }
    }
    public var body: some View {
      Button {
        picking = true
      } label: {
        VStack(spacing: theme.spacing) {
          if let content {
            content
          } else {
            Image(systemName: "square.and.arrow.up")
            Text(t("fileDropzone.dropHere", defaultValue: "Drop files here or click to browse"))
            if let accept = policy.accept {
              Text(
                galleryText(nil, "fileDropzone.accepts", "Accepts: {{accept}}", ["accept": accept])
              ).font(theme.captionFont)
            }
          }
        }.frame(maxWidth: .infinity).padding(theme.spacing)
          .overlay {
            RoundedRectangle(cornerRadius: theme.radius).strokeBorder(
              theme.color(hovering ? "primary" : "border"),
              style: StrokeStyle(dash: [theme.spacing]))
          }.contentShape(Rectangle())
      }.buttonStyle(.plain)
        .disabled(policy.disabled).accessibilityIdentifier("file-dropzone")
        .fileImporter(
          isPresented: $picking, allowedContentTypes: allowed,
          allowsMultipleSelection: policy.multiple
        ) { result in
          Task { @MainActor in
            do { receive(try result.get()) } catch { onError(error) }
          }
        }
        .dropDestination(for: URL.self) { urls, _ in
          guard !policy.disabled, !urls.isEmpty, urls.allSatisfy(\.isFileURL) else { return false }
          receive(urls)
          return true
        } isTargeted: {
          hovering = $0 && !policy.disabled
        }
    }
  }

  public struct MoleculeImageGalleryEditor: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var picking = false
    @State private var confirming = false
    @State private var target = 0
    @State private var errorText: String?
    private let editor: GalleryEditor
    private let header, counter, status: AnyView?
    private let dropZoneTitle, dropZoneHint, confirmRemoveMessage: String?
    private let emptySlotIcon: String
    public init(
      _ editor: GalleryEditor, header: AnyView? = nil, counter: AnyView? = nil,
      status: AnyView? = nil, dropZoneTitle: String? = nil, dropZoneHint: String? = nil,
      confirmRemoveMessage: String? = nil, emptySlotIcon: String = "plus"
    ) {
      self.editor = editor
      self.header = header
      self.counter = counter
      self.status = status
      self.dropZoneTitle = dropZoneTitle
      self.dropZoneHint = dropZoneHint
      self.confirmRemoveMessage = confirmRemoveMessage
      self.emptySlotIcon = emptySlotIcon
    }
    private var hero: some View {
      VStack(spacing: theme.spacing) {
        Image(systemName: "photo.on.rectangle")
        Text(
          dropZoneTitle
            ?? t("imageGalleryEditor.dropZone.title", defaultValue: "Drag and drop assets here")
        ).font(theme.headingFont)
        Text(
          dropZoneHint
            ?? t("imageGalleryEditor.dropZone.hint", defaultValue: "or click to browse local files")
        ).font(theme.captionFont)
      }.aspectRatio(SlidePreview.Aspect.wide.ratio, contentMode: .fit)
    }
    private func slot(_ index: Int) -> some View {
      let image = editor.slots[index]
      return Button {
        switch editor.select(index) {
        case .add(let targetIndex):
          target = targetIndex
          picking = true
        case .remove: confirming = true
        case nil: break
        }
      } label: {
        if let image {
          GalleryPicture(source: image, alt: "", ratio: 1)
            .clipShape(RoundedRectangle(cornerRadius: theme.radius))
            .overlay(alignment: .topTrailing) {
              Image(systemName: "minus.circle.fill").padding(theme.spacing)
            }
        } else {
          RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color("border"))
            .aspectRatio(1, contentMode: .fit).overlay { Image(systemName: emptySlotIcon) }
        }
      }.buttonStyle(.plain)
        .accessibilityLabel(
          image == nil
            ? t("imageGalleryEditor.aria.addImage", defaultValue: "Add image")
            : t("imageGalleryEditor.aria.removeImage", defaultValue: "Remove image")
        )
        .accessibilityValue(String(index + 1))
        .accessibilityIdentifier("image-gallery-editor-slot-\(index)")
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if header != nil || counter != nil {
          HStack {
            header
            Spacer()
            counter
          }
        }
        MoleculeFileDropzone(
          FileSelection(accept: "image/*", multiple: true), rejectBatch: true,
          content: AnyView(hero),
          onRejected: { _ in
            errorText = t("imageGalleryEditor.invalidType", defaultValue: "Choose only image files")
          }, onError: { errorText = $0.localizedDescription }
        ) { files in
          errorText = nil
          Task { await editor.place(files) }
        }.accessibilityIdentifier("image-gallery-editor-dropzone")
        LazyVGrid(
          columns: Array(repeating: GridItem(.flexible(), spacing: theme.spacing), count: 2),
          spacing: theme.spacing
        ) {
          ForEach(editor.slots.indices, id: \.self) { i in slot(i) }
        }
        if let status { status.accessibilityIdentifier("image-gallery-editor-status") }
        if let message = errorText ?? editor.error?.localizedDescription {
          Text(message).foregroundStyle(theme.color("error"))
        }
      }
      .fileImporter(isPresented: $picking, allowedContentTypes: [.image]) { result in
        Task { @MainActor in
          do {
            errorText = nil
            let file = try SelectedFile(local: result.get())
            await editor.place([file], at: target)
          } catch { errorText = error.localizedDescription }
        }
      }
      .alert(
        t("imageGalleryEditor.remove.title", defaultValue: "Remove image?"),
        isPresented: $confirming
      ) {
        Button(t("common.cancel", defaultValue: "Cancel"), role: .cancel) { editor.cancelRemoval() }
        Button(t("common.remove", defaultValue: "Remove"), role: .destructive) {
          editor.confirmRemoval()
        }
      } message: {
        Text(
          confirmRemoveMessage
            ?? t("imageGalleryEditor.remove.message", defaultValue: "Remove this image?"))
      }
      .onDisappear { editor.cancelPending() }
    }
  }

  public struct MoleculeFileIcon: View {
    private let kind: FileSummary.Kind
    private let size: Double
    private let label: String?
    public init(_ kind: FileSummary.Kind, size: Double = 24, label: String? = nil) {
      self.kind = kind
      self.size = size
      self.label = label
    }
    public var body: some View {
      Image(systemName: kind.symbol).resizable().scaledToFit().frame(width: size, height: size)
        .accessibilityLabel(label ?? kind.label()).accessibilityIdentifier("file-card-icon")
    }
  }

  public struct MoleculeFileCard: View {
    @Environment(\.moleculeTheme) private var theme
    private let file: FileSummary
    private let selected: Bool
    private let layout: FileSummary.Layout
    private let actions: AnyView?
    private let contextMenu: ((FileSummary) -> AnyView)?
    private let onClick: ((FileSummary) -> Void)?
    private let identifier: String
    public init(
      _ file: FileSummary, selected: Bool = false, layout: FileSummary.Layout = .grid,
      identifier: String? = nil, actions: AnyView? = nil,
      contextMenu: ((FileSummary) -> AnyView)? = nil, onClick: ((FileSummary) -> Void)? = nil
    ) {
      self.file = file
      self.selected = selected
      self.layout = layout
      self.actions = actions
      self.contextMenu = contextMenu
      self.onClick = onClick
      self.identifier = identifier ?? "file-card-" + file.id
    }
    private var stack: AnyLayout {
      layout == .row
        ? AnyLayout(HStackLayout(spacing: theme.spacing))
        : AnyLayout(VStackLayout(spacing: theme.spacing))
    }
    private var details: some View {
      stack {
        if let thumbnail = file.thumbnail {
          GalleryPicture(source: thumbnail, alt: file.name, ratio: 1)
            .frame(
              maxWidth: layout == .row ? theme.spacingScale["xxxl"] ?? theme.spacing : .infinity)
        } else {
          MoleculeFileIcon(file.kind)
        }
        VStack(alignment: layout == .row ? .leading : .center, spacing: theme.spacing) {
          Text(file.name).font(theme.headingFont).accessibilityIdentifier("file-card-name")
          HStack(spacing: theme.spacing) {
            if let size = file.sizeLabel() {
              Text(size).accessibilityLabel(
                galleryText(nil, "file-card.aria.size", "Size {{size}}", ["size": size])
              )
              .accessibilityIdentifier("file-card-size")
            }
            if let when = file.modified() {
              Text(when).accessibilityLabel(
                galleryText(nil, "file-card.aria.modified", "Modified {{when}}", ["when": when])
              )
              .accessibilityIdentifier("file-card-modified")
            }
          }.font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
        }
      }.frame(maxWidth: .infinity, alignment: layout == .row ? .leading : .center).contentShape(
        Rectangle())
    }
    public var body: some View {
      MoleculeCard {
        stack {
          if let onClick {
            Button {
              onClick(file)
            } label: {
              details
            }.buttonStyle(.plain)
              .accessibilityLabel(file.label()).accessibilityAddTraits(selected ? .isSelected : [])
              .accessibilityIdentifier("file-card-select")
          } else {
            details
          }
          if let actions { actions.accessibilityIdentifier("file-card-actions") }
        }
      }.overlay {
        if selected {
          RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color("primary"))
            .allowsHitTesting(false)
        }
      }
      .contextMenu { if let contextMenu { contextMenu(file) } }
      .accessibilityElement(children: .contain).accessibilityLabel(file.label())
      .accessibilityIdentifier(identifier)
    }
  }

  public struct MoleculeSlideThumbnail<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let preview: SlidePreview
    private let content: Content
    private let select: (Int) -> Void
    public init(
      _ preview: SlidePreview, select: @escaping (Int) -> Void = { _ in },
      @ViewBuilder content: () -> Content
    ) {
      self.preview = preview
      self.select = select
      self.content = content()
    }
    public init(_ preview: SlidePreview, select: @escaping (Int) -> Void = { _ in })
    where Content == EmptyView {
      self.init(preview, select: select) { EmptyView() }
    }
    public var body: some View {
      Button {
        select(preview.index)
      } label: {
        content.frame(width: preview.width, height: preview.height)
          .background(theme.color("surfaceSecondary"))
          .overlay(alignment: .topLeading) {
            Text(verbatim: String(preview.index)).font(theme.captionFont)
              .padding(theme.spacingScale["xs"] ?? theme.spacing)
              .background(theme.color("surface"), in: Capsule())
          }
          .clipShape(RoundedRectangle(cornerRadius: theme.radius))
          .overlay {
            RoundedRectangle(cornerRadius: theme.radius).strokeBorder(
              theme.color(preview.active ? "primary" : "border"))
          }
      }.buttonStyle(.plain).accessibilityLabel(preview.label())
        .accessibilityAddTraits(preview.active ? .isSelected : []).accessibilityIdentifier(
          "slide-thumbnail")
    }
  }

  public struct MoleculeReorderableList<Item: Identifiable, Content: View>: View
  where Item.ID == String {
    @Environment(\.moleculeTheme) private var theme
    @State private var token = UUID().uuidString
    @State private var dragging: String?
    @State private var over: String?
    @FocusState private var focus: String?
    @Binding private var items: [Item]
    private let handle: ((Item) -> AnyView)?
    private let changed: ([Item]) -> Void
    private let row: (Item, Bool) -> Content
    public init(
      _ items: Binding<[Item]>, handle: ((Item) -> AnyView)? = nil,
      onReorder: @escaping ([Item]) -> Void = { _ in },
      @ViewBuilder row: @escaping (Item, Bool) -> Content
    ) {
      self._items = items
      self.handle = handle
      self.changed = onReorder
      self.row = row
    }
    private func buttonID(_ id: String, _ move: ListOrder.Move) -> String {
      (move == .up ? "reorderable-move-up-" : "reorderable-move-down-") + id
    }
    @discardableResult private func move(
      _ id: String, over target: String, refocus: ListOrder.Move? = nil
    ) -> Bool {
      var order = ListOrder(items.map(\.id))
      guard order.move(id, over: target) else { return false }
      let byID = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
      let next = order.ids.compactMap { byID[$0] }
      items = next
      changed(next)
      if let refocus { focus = buttonID(id, order.focus(after: refocus, id: id)) }
      return true
    }
    private func step(_ id: String, _ direction: ListOrder.Move) {
      guard let target = ListOrder(items.map(\.id)).neighbor(id, direction) else { return }
      move(id, over: target, refocus: direction)
    }
    private func controls(_ id: String, order: ListOrder) -> some View {
      ForEach(ListOrder.Move.allCases, id: \.self) { direction in
        let action =
          direction == .up
          ? t("reorderableList.moveUp", defaultValue: "Move up")
          : t("reorderableList.moveDown", defaultValue: "Move down")
        let label = galleryText(
          nil, "ui.dragDrop.moveAtPosition", "{{action}}, {{position}}",
          ["action": action, "position": order.position(id) ?? ""])
        Button {
          step(id, direction)
        } label: {
          Image(systemName: direction == .up ? "arrow.up" : "arrow.down")
        }.disabled(order.neighbor(id, direction) == nil)
          .focused($focus, equals: buttonID(id, direction))
          .accessibilityLabel(label).accessibilityIdentifier(buttonID(id, direction))
      }
    }
    private func preview(_ item: Item) -> some View {
      row(item, true).onAppear { dragging = item.id }.onDisappear {
        dragging = nil
        over = nil
      }
    }
    private func entry(_ item: Item, order: ListOrder) -> some View {
      HStack(spacing: theme.spacing) {
        if let handle {
          handle(item).accessibilityLabel(
            t("reorderableList.dragHandle", defaultValue: "Drag to reorder")
          )
          .draggable(token + item.id) { preview(item) }
          row(item, dragging == item.id)
        } else {
          row(item, dragging == item.id).draggable(token + item.id) { preview(item) }
        }
        Spacer()
        controls(item.id, order: order)
      }.padding(theme.spacing)
        .overlay {
          if over == item.id {
            RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color("primary"))
              .allowsHitTesting(false)
          }
        }
        .dropDestination(for: String.self) { values, _ in
          dragging = nil
          over = nil
          guard let value = values.first, value.hasPrefix(token) else { return false }
          return move(String(value.dropFirst(token.count)), over: item.id)
        } isTargeted: { active in
          if active { over = item.id } else if over == item.id { over = nil }
        }
        .onKeyPress(keys: [.upArrow, .downArrow], phases: .down) { key in
          guard key.modifiers.contains(.option) else { return .ignored }
          step(item.id, key.key == .upArrow ? .up : .down)
          return .handled
        }
    }
    public var body: some View {
      let order = ListOrder(items.map(\.id))
      LazyVStack(spacing: theme.spacing) {
        ForEach(items) { item in entry(item, order: order) }
      }
    }
  }
#endif

import Foundation
import MoleculeCore

#if canImport(CoreGraphics)
  import CoreGraphics
#endif
#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// App links participate in route history. Anchors are literal document URLs
/// and never enter the router, including when their origin is the app itself.
public struct RendererLink: Sendable {
  public enum Intent: Sendable, Equatable {
    case route(String, replace: Bool, state: RouteValue?)
    case external(URL)
    case stay
  }
  public enum Failure: Error, Equatable {
    case missingDocumentURL, invalidDestination, missingRouter
  }
  public let target: String
  public let document: URL?
  public let anchor: Bool
  public let replace: Bool
  public let state: RouteValue?
  public init(
    to target: String, document: URL? = nil, replace: Bool = false, state: RouteValue? = nil
  ) {
    self.target = target
    self.document = document
    self.anchor = false
    self.replace = replace
    self.state = state
  }
  public init(href: String, document: URL? = nil) {
    self.target = href
    self.document = document
    self.anchor = true
    self.replace = false
    self.state = nil
  }
  public func resolve() throws -> Intent {
    guard !target.contains("\\"), target.rangeOfCharacter(from: .controlCharacters) == nil else {
      throw Failure.invalidDestination
    }
    if anchor, target == "#" { return .stay }
    if !anchor, let path = RouteLink(target, origin: document).localPath {
      return .route(path, replace: replace, state: state)
    }
    guard let destination = URL(string: target, relativeTo: document)?.absoluteURL else {
      throw Failure.invalidDestination
    }
    guard let scheme = destination.scheme?.lowercased() else { throw Failure.missingDocumentURL }
    guard !["javascript", "data", "vbscript", "file"].contains(scheme), destination.user == nil,
      destination.password == nil
    else { throw Failure.invalidDestination }
    if ["http", "https"].contains(scheme), destination.host?.isEmpty != false {
      throw Failure.invalidDestination
    }
    return .external(destination)
  }

  /// Delegates to the host only after target and ancestor handlers have run.
  @MainActor @discardableResult public func follow(
    id: String, router: (any RoutingProvider)? = nil,
    parents: [KitEvent.Target] = [], onClick: (inout KitEvent) -> Void = { _ in },
    open: (URL) -> Void
  ) async throws -> Bool {
    var event = KitEvent(.press(position: nil, count: 1), target: .init(id, value: .text(target)))
    event.dispatch(parents: parents, listener: onClick)
    guard !event.defaultPrevented else { return false }
    switch try resolve() {
    case .stay: return false
    case .external(let url):
      open(url)
      return true
    case .route(let path, let replace, let state):
      guard let router else { throw Failure.missingRouter }
      return try await router.navigate(path, options: .init(replace: replace, state: state))
    }
  }
}

public struct RendererImage: Sendable, Equatable {
  public enum Fit: Sendable { case cover, contain, fill, none }
  public struct Layout: Equatable, Sendable {
    public let viewport: CGSize
    public let image: CGRect
  }
  public let source: URL
  public let alt: String
  public let title: String?
  public var width, height: CGFloat?
  public var fit: Fit
  public var decorative: Bool { alt.isEmpty }
  public init(
    _ source: URL, alt: String, title: String? = nil, width: CGFloat? = nil, height: CGFloat? = nil,
    fit: Fit = .fill
  ) {
    self.source = source
    self.alt = alt
    self.title = title
    self.width = width
    self.height = height
    self.fit = fit
  }
  public func layout(intrinsic: CGSize) -> Layout? {
    guard intrinsic.width.isFinite, intrinsic.height.isFinite, intrinsic.width > 0,
      intrinsic.height > 0
    else { return nil }
    let ratio = intrinsic.width / intrinsic.height
    let w = width ?? height.map { $0 * ratio } ?? intrinsic.width
    let h = height ?? width.map { $0 / ratio } ?? intrinsic.height
    guard w.isFinite, h.isFinite, w >= 0, h >= 0 else { return nil }
    let viewport = CGSize(width: w, height: h)
    let size: CGSize
    switch fit {
    case .fill: size = viewport
    case .none: size = intrinsic
    case .cover, .contain:
      let scale =
        fit == .cover
        ? max(w / intrinsic.width, h / intrinsic.height)
        : min(w / intrinsic.width, h / intrinsic.height)
      size = CGSize(width: intrinsic.width * scale, height: intrinsic.height * scale)
    }
    guard size.width.isFinite, size.height.isFinite else { return nil }
    return .init(
      viewport: viewport,
      image: .init(
        x: (w - size.width) / 2, y: (h - size.height) / 2, width: size.width, height: size.height))
  }
  public func bytes() async throws -> Data {
    let data: Data
    switch source.scheme?.lowercased() {
    case "file": data = try Data(contentsOf: source, options: .mappedIfSafe)
    case "data":
      let parts = source.absoluteString.split(separator: ",", maxSplits: 1)
      guard parts.count == 2, parts[0].lowercased().hasPrefix("data:image/"),
        parts[0].lowercased().hasSuffix(";base64"), let encoded = parts[1].removingPercentEncoding,
        let payload = Data(base64Encoded: encoded)
      else { throw URLError(.cannotDecodeRawData) }
      data = payload
    case "http", "https":
      let (payload, response) = try await URLSession.shared.data(from: source)
      guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode)
      else { throw URLError(.badServerResponse) }
      data = payload
    default: throw URLError(.unsupportedURL)
    }
    try Task.checkCancellation()
    guard !data.isEmpty else { throw URLError(.zeroByteResource) }
    return data
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import ImageIO

  public struct MoleculeKitLink<Label: View>: View {
    @Environment(\.openURL) private var openURL
    @Environment(\.moleculeTheme) private var theme
    let link: RendererLink
    let id: String
    let router: (any RoutingProvider)?
    let title: String?
    let onClick: (inout KitEvent) -> Void
    let onError: (any Error) -> Void
    let label: Label
    public init(
      _ link: RendererLink, id: String, router: (any RoutingProvider)? = nil, title: String? = nil,
      onClick: @escaping (inout KitEvent) -> Void = { _ in },
      onError: @escaping (any Error) -> Void = { _ in }, @ViewBuilder label: () -> Label
    ) {
      self.link = link
      self.id = id
      self.router = router
      self.title = title
      self.onClick = onClick
      self.onError = onError
      self.label = label()
    }
    public var body: some View {
      Button {
        Task { @MainActor in
          do {
            try await link.follow(
              id: id, router: router, onClick: onClick, open: { url in openURL(url) })
          } catch { onError(error) }
        }
      } label: {
        label
      }
      .buttonStyle(.plain)
      .foregroundStyle(theme.color("primary"))
      .accessibilityAddTraits(.isLink)
      .accessibilityRemoveTraits(.isButton)
      .accessibilityIdentifier(id)
      .help(title ?? "")
    }
  }

  public struct MoleculeKitImage: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var decoded: CGImage?
    @State private var failed = false
    let model: RendererImage
    let id: String
    let onLoad: () -> Void
    let onError: (any Error) -> Void
    public init(
      _ model: RendererImage, id: String, onLoad: @escaping () -> Void = {},
      onError: @escaping (any Error) -> Void = { _ in }
    ) {
      self.model = model
      self.id = id
      self.onLoad = onLoad
      self.onError = onError
    }
    public var body: some View {
      Group {
        if let decoded,
          let layout = model.layout(intrinsic: CGSize(width: decoded.width, height: decoded.height))
        {
          Image(decorative: decoded, scale: 1).resizable()
            .frame(width: layout.image.width, height: layout.image.height)
            .frame(width: layout.viewport.width, height: layout.viewport.height)
            .clipped()
        } else if failed {
          Text(model.alt).foregroundStyle(theme.color("textSecondary"))
        } else {
          MoleculeSpinner()
        }
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(model.alt)
      .accessibilityHidden(model.decorative)
      .accessibilityIdentifier(id)
      .help(model.title ?? "")
      .task(id: model.source) {
        decoded = nil
        failed = false
        do {
          let data = try await model.bytes()
          try Task.checkCancellation()
          guard let source = CGImageSourceCreateWithData(data as CFData, nil),
            let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
            model.layout(intrinsic: CGSize(width: image.width, height: image.height)) != nil
          else { throw URLError(.cannotDecodeContentData) }
          decoded = image
          onLoad()
        } catch {
          guard !Task.isCancelled else { return }
          failed = true
          onError(error)
        }
      }
    }
  }
#endif

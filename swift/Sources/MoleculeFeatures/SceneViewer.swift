import Foundation
import MoleculeCore
import Observation

/// Owns the geometry and texture arrays for one model. Material keys are face indices.
public final class ViewerAsset: Sendable {
  public typealias Vector = ModelScene.Vector
  public struct Texture: Sendable {
    public typealias UV = SIMD2<Double>
    public enum Wrap: Int, Sendable {
      case clamp = 33071
      case mirroredRepeat = 33648
      case repeatTile = 10497
    }
    public let raster: AssetRaster
    public let a, b, c: UV
    public let horizontal, vertical: Wrap
    public let linear: Bool
    public init(
      _ raster: AssetRaster, a: UV, b: UV, c: UV, horizontal: Wrap = .repeatTile,
      vertical: Wrap = .repeatTile, linear: Bool = false
    ) {
      self.raster = raster
      self.a = a
      self.b = b
      self.c = c
      self.horizontal = horizontal
      self.vertical = vertical
      self.linear = linear
    }
    public func sample(_ weights: Vector) -> (Vector, UInt8) {
      let uv = a * weights.x + b * weights.y + c * weights.z
      func coordinate(_ u: Double, _ n: Int, _ mode: Wrap) -> Double {
        guard u.isFinite else { return 0 }
        switch mode {
        case .clamp: return min(1, max(0, u)) * Double(n)
        case .repeatTile: return (u - floor(u)) * Double(n)
        case .mirroredRepeat:
          let value = abs(u.truncatingRemainder(dividingBy: 2))
          return min(value, 2 - value) * Double(n)
        }
      }
      func index(_ i: Int, _ n: Int, _ mode: Wrap) -> Int {
        mode == .repeatTile ? ((i + n) % n) : min(n - 1, max(0, i))
      }
      let x = coordinate(uv.x, raster.width, horizontal)
      let y = coordinate(uv.y, raster.height, vertical)
      func pixel(_ column: Int, _ row: Int) -> SIMD4<Double> {
        let i =
          4
          * (index(row, raster.height, vertical) * raster.width
            + index(column, raster.width, horizontal))
        let p = raster.pixels
        return SIMD4(Double(p[i]), Double(p[i + 1]), Double(p[i + 2]), Double(p[i + 3]))
      }
      let color: SIMD4<Double>
      if linear {
        let i = Int(floor(x - 0.5))
        let j = Int(floor(y - 0.5))
        let tx = x - 0.5 - Double(i)
        let ty = y - 0.5 - Double(j)
        let top = pixel(i, j) * (1 - tx) + pixel(i + 1, j) * tx
        let bottom = pixel(i, j + 1) * (1 - tx) + pixel(i + 1, j + 1) * tx
        color = top * (1 - ty) + bottom * ty
      } else {
        color = pixel(Int(x), Int(y))
      }
      return (Vector(color.x, color.y, color.z) / 255, UInt8(clamping: Int(color.w.rounded())))
    }
  }
  public let model: ModelScene
  public let textures: [Int: Texture]
  public init(_ model: ModelScene, textures: [Int: Texture] = [:]) {
    self.model = model
    self.textures = model.materials.compactMapValues { $0.baseColorTexture }.merging(textures) {
      _, override in override
    }
  }
  /// Directional Lambert terms plus the studio ambient or sunset hemisphere term.
  public static func illumination(_ lights: ModelScene.Lighting, normal n: Vector) -> Vector {
    func directional(_ axis: Vector) -> Double {
      max(0, (n * axis).sum() / sqrt((axis * axis).sum()))
    }
    switch lights {
    case .flat: return Vector(repeating: 1)
    case .studio:
      let key = 1.1 * directional(Vector(5, 5, 5))
      let fill = 0.6 * directional(Vector(-5, 2, 3))
      let back = 0.4 * directional(Vector(0, 4, -5))
      return Vector(repeating: 0.4 + key + fill + back)
    case .sunset:
      let sky = Vector(255, 179, 122)
      let ground = Vector(42, 24, 80)
      let ambient = (ground + (sky - ground) * ((1 + n.y) / 2)) * 0.7
      let sun = Vector(255, 138, 74) * (1.4 * directional(Vector(5, 3, 2)))
      let fill = Vector(102, 136, 204) * (0.4 * directional(Vector(-4, 2, -3)))
      return (ambient + sun + fill) / 255
    }
  }
  /// Per-pixel depth testing and perspective-correct UV interpolation. A missing
  /// background preserves transparency for compositing by the host.
  public func frame(
    camera: ModelScene.Camera, width: Int, height: Int, lighting: ModelScene.Lighting,
    tint: Vector, background: PickerColor? = nil
  ) throws -> AssetRaster {
    guard width > 0, height > 0, width <= 16_777_216 / height else { throw CropError.dimensions }
    var rgba = [UInt8](repeating: 0, count: try AssetRaster.length(width, height))
    var depth = [Double](repeating: .infinity, count: width * height)
    if let background {
      for i in stride(from: 0, to: rgba.count, by: 4) {
        rgba[i] = background.r
        rgba[i + 1] = background.g
        rgba[i + 2] = background.b
        rgba[i + 3] = 255
      }
    }
    func project(_ v: Vector) -> Vector? {
      camera.project(v, width: Double(width), height: Double(height))
    }
    func bounds(_ a: Double, _ b: Double, _ c: Double, _ length: Int) -> Range<Int> {
      let lower = max(0, min(Double(length), floor(min(a, b, c))))
      let upper = max(lower, min(Double(length), ceil(max(a, b, c))))
      return Int(lower)..<Int(upper)
    }
    func byte(_ value: Double) -> UInt8 {
      value.isFinite ? UInt8((max(0, min(1, value)) * 255).rounded()) : 0
    }
    var opaque: [Int] = []
    var transparent: [(Int, Double)] = []
    for (i, face) in model.faces.enumerated() {
      if model.materials[i]?.alphaMode == .blend {
        let midpoint = (face.a + face.b + face.c) / 3
        transparent.append((i, project(midpoint)?.z ?? 0))
      } else {
        opaque.append(i)
      }
    }
    transparent.sort { $0.1 > $1.1 }
    for index in opaque + transparent.map({ $0.0 }) {
      let face = model.faces[index]
      try Task.checkCancellation()
      guard let a = project(face.a), let b = project(face.b), let c = project(face.c) else {
        continue
      }
      let ab = b - a
      let ac = c - a
      let area = ab.x * ac.y - ab.y * ac.x
      guard area.isFinite, abs(area) > 1e-12 else { continue }
      let material = model.materials[index]
      if let material, !material.doubleSided, area > 0 { continue }
      let texture = textures[index]
      let base = face.color ?? (texture == nil ? tint : Vector(repeating: 1))
      let rgb = base * Self.illumination(lighting, normal: face.normal)
      let columns = bounds(a.x, b.x, c.x, width)
      for y in bounds(a.y, b.y, c.y, height) {
        try Task.checkCancellation()
        for x in columns {
          let dx = Double(x) + 0.5 - a.x
          let dy = Double(y) + 0.5 - a.y
          let v = (dx * ac.y - dy * ac.x) / area
          let w = (dy * ab.x - dx * ab.y) / area
          let u = 1 - v - w
          guard min(u, v, w) >= -1e-10 else { continue }
          let weights = Vector(u / a.z, v / b.z, w / c.z)
          let z = 1 / weights.sum()
          let i = y * width + x
          guard z < depth[i] else { continue }
          var color = rgb
          var alpha: UInt8 = 255
          if let material {
            guard
              let fragment = material.shade(
                weights: weights * z, face: face, back: area > 0, lighting: lighting,
                camera: camera, texture: texture)
            else { continue }
            color = fragment.0
            alpha = fragment.1
          } else if let texture {
            let sample = texture.sample(weights * z)
            guard sample.1 > 0 else { continue }
            color *= sample.0
            alpha = sample.1
          }
          if alpha != 255 {
            let amount = Double(alpha) / 255
            let underneath = Double(rgba[4 * i + 3]) / 255 * (1 - amount)
            let base =
              Vector(Double(rgba[4 * i]), Double(rgba[4 * i + 1]), Double(rgba[4 * i + 2])) / 255
            color = (color * amount + base * underneath) / (amount + underneath)
            alpha = byte(amount + underneath)
          }
          depth[i] = z
          rgba[4 * i] = byte(color.x)
          rgba[4 * i + 1] = byte(color.y)
          rgba[4 * i + 2] = byte(color.z)
          rgba[4 * i + 3] = alpha
        }
      }
    }
    return try AssetRaster(width: width, height: height, pixels: rgba)
  }
}

@Observable @MainActor public final class ViewerController {
  public struct Source: Sendable, Equatable {
    public let url: URL
    public let format: ModelScene.Format
    public let lighting: ModelScene.Lighting
    public let background: PickerColor?
    public init(
      _ url: URL, format: ModelScene.Format? = nil, lighting: ModelScene.Lighting = .studio,
      background: PickerColor? = nil
    ) {
      self.url = url
      self.format = .resolve(url.absoluteString, explicit: format)
      self.lighting = lighting
      self.background = background
    }
  }
  public enum Phase: Equatable, Sendable {
    case idle, loading, ready
    case failed(String)
  }
  public typealias Loader = @Sendable (Source) async throws -> ViewerAsset
  public private(set) var phase: Phase = .idle
  public private(set) var failure: (any Error)?
  public private(set) var source: Source?
  public private(set) var asset: ViewerAsset?
  public private(set) var camera: ModelScene.Camera?
  public var autoRotate = false
  public var cameraTarget: ModelScene.Vector? {
    didSet { if cameraTarget != oldValue { resetCamera() } }
  }
  @ObservationIgnored public var onLoad: (@MainActor () -> Void)?
  @ObservationIgnored public var onError: (@MainActor (any Error) -> Void)?
  @ObservationIgnored private var current: Task<ViewerAsset, any Error>?
  @ObservationIgnored private var generation = UUID()
  private let loader: Loader
  public init(
    loader: @escaping Loader = { source in
      ViewerAsset(try await ModelScene.load(source.url, format: source.format))
    }
  ) { self.loader = loader }
  public func mount(_ value: Source, force: Bool = false) async {
    guard force || source != value else { return }
    unmount()
    source = value
    phase = .loading
    let token = generation
    let task = Task { [loader] in try await loader(value) }
    current = task
    do {
      let loaded = try await withTaskCancellationHandler(
        operation: { try await task.value }, onCancel: { task.cancel() })
      guard generation == token else { return }
      try Task.checkCancellation()
      current = nil
      asset = loaded
      resetCamera()
      phase = .ready
      onLoad?()
    } catch {
      guard generation == token else { return }
      if Task.isCancelled {
        unmount()
        return
      }
      current = nil
      failure = error
      phase = .failed(error.localizedDescription)
      onError?(error)
    }
  }
  public func unmount() {
    generation = UUID()
    current?.cancel()
    current = nil
    source = nil
    failure = nil
    camera = nil
    asset = nil
    phase = .idle
  }
  public func resetCamera() {
    camera = asset?.model.fit(target: cameraTarget)
  }
  public func orbit(yaw: Double, pitch: Double, zoom: Double = 1) {
    guard var camera, let asset, yaw.isFinite, pitch.isFinite, zoom.isFinite, zoom > 0 else {
      return
    }
    camera.yaw = (camera.yaw + yaw).truncatingRemainder(dividingBy: 2 * .pi)
    camera.pitch = min(.pi / 2, max(-.pi / 2, camera.pitch + pitch))
    let distance = asset.model.fit(target: cameraTarget).distance
    camera.distance = min(10 * distance, max(distance / 10, camera.distance / zoom))
    self.camera = camera
  }
  public func advance(seconds: Double, reduceMotion: Bool = false) {
    guard autoRotate, !reduceMotion, seconds > 0 else { return }
    orbit(yaw: seconds * .pi / 15, pitch: 0)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  /// A controllable viewport with per-pixel depth testing and orbit controls.
  public struct MoleculeSceneViewport: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.self) private var environment
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.displayScale) private var scale
    @State private var image: CGImage?
    @State private var drag = CGSize.zero
    @State private var zoom = 1.0
    private let controller: ViewerController
    private let source: ViewerController.Source
    private let classes: String
    public init(
      _ controller: ViewerController, source: ViewerController.Source, classes: String = ""
    ) {
      self.controller = controller
      self.source = source
      self.classes = classes
    }
    private struct Snapshot: Equatable {
      let asset: ObjectIdentifier
      let size: CGSize
      let tint, target: ModelScene.Vector
      let yaw, pitch, distance: Double
      let animate: Bool
    }
    private func canvas(_ asset: ViewerAsset, camera: ModelScene.Camera, size: CGSize) -> some View
    {
      let resolved = theme.color("primary").resolve(in: environment)
      let tint = ModelScene.Vector(
        Double(resolved.red), Double(resolved.green), Double(resolved.blue))
      let factor = min(scale, 1024 / max(1, size.width, size.height))
      let width = Int(max(1, size.width * factor))
      let height = Int(max(1, size.height * factor))
      let snapshot = Snapshot(
        asset: ObjectIdentifier(asset), size: CGSize(width: width, height: height), tint: tint,
        target: camera.target, yaw: camera.yaw, pitch: camera.pitch, distance: camera.distance,
        animate: controller.autoRotate && !reduced)
      return ZStack {
        if let image { Image(decorative: image, scale: 1).resizable() } else { ProgressView() }
      }
      .frame(width: size.width, height: size.height)
      .contentShape(Rectangle())
      .gesture(
        DragGesture().onChanged { value in
          let delta = value.translation
          controller.orbit(
            yaw: Double(drag.width - delta.width) / 100,
            pitch: Double(delta.height - drag.height) / 100)
          drag = delta
        }.onEnded { _ in drag = .zero }
      )
      .simultaneousGesture(
        MagnifyGesture().onChanged { value in
          let next = Double(value.magnification)
          controller.orbit(yaw: 0, pitch: 0, zoom: next / zoom)
          zoom = next
        }.onEnded { _ in zoom = 1 }
      )
      .onTapGesture(count: 2) { controller.resetCamera() }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(t("threeViewer.aria.canvas", defaultValue: "3D model viewer"))
      .accessibilityIdentifier("three-viewer-canvas")
      .accessibilityAdjustableAction { direction in
        switch direction {
        case .increment: controller.orbit(yaw: 0, pitch: 0, zoom: 1.25)
        case .decrement: controller.orbit(yaw: 0, pitch: 0, zoom: 0.8)
        @unknown default: break
        }
      }
      .task(id: snapshot) {
        let start = Date()
        let input = source
        let job = Task.detached(priority: .userInitiated) {
          try asset.frame(
            camera: camera, width: width, height: height, lighting: input.lighting, tint: tint,
            background: input.background)
        }
        do {
          let pixels = try await withTaskCancellationHandler(
            operation: { try await job.value }, onCancel: { job.cancel() })
          try Task.checkCancellation()
          image = try pixels.image()
          if snapshot.animate {
            let remaining = 1.0 / 30 + start.timeIntervalSinceNow
            if remaining > 0 { try await Task.sleep(for: .seconds(remaining)) }
            try Task.checkCancellation()
            controller.advance(seconds: -start.timeIntervalSinceNow, reduceMotion: reduced)
          }
        } catch {
          if !Task.isCancelled { controller.onError?(error) }
        }
      }
    }
    public var body: some View {
      GeometryReader { proxy in
        ZStack {
          if let background = source.background {
            Color(
              red: Double(background.r) / 255, green: Double(background.g) / 255,
              blue: Double(background.b) / 255)
          }
          if case .failed = controller.phase {
            Text(t("threeViewer.error", defaultValue: "Failed to load 3D model."))
              .foregroundStyle(theme.color("error")).accessibilityIdentifier("three-viewer-error")
          } else if let asset = controller.asset, let camera = controller.camera,
            controller.source == source
          {
            canvas(asset, camera: camera, size: proxy.size)
          } else {
            ProgressView(t("threeViewer.loading", defaultValue: "Loading 3D model…"))
              .accessibilityIdentifier("three-viewer-loading")
          }
        }.frame(width: proxy.size.width, height: proxy.size.height)
      }.moleculeClasses(classes)
        .accessibilityIdentifier("three-viewer")
        .task(id: source) {
          image = nil
          await controller.mount(source)
        }
        .onDisappear {
          controller.unmount()
          image = nil
        }
    }
  }
#endif

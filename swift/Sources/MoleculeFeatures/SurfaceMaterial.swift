import Foundation

struct GLImage: Decodable {
  let uri, mimeType: String?
  let bufferView: Int?
}
struct GLTexture: Decodable {
  let source: Int
  let sampler: Int?
}
struct GLSampler: Decodable {
  let wrapS, wrapT, magFilter, minFilter: Int?
}
struct GLMaterial: Decodable {
  struct Reference: Decodable {
    struct Extensions: Decodable {
      struct Transform: Decodable {
        let offset, scale: [Double]?
        let rotation: Double?
        let texCoord: Int?
      }
      enum CodingKeys: String, CodingKey { case transform = "KHR_texture_transform" }
      let transform: Transform?
    }
    let index: Int
    let texCoord: Int?
    let strength, scale: Double?
    let extensions: Extensions?
  }
  struct PBR: Decodable {
    let baseColorFactor: [Double]?
    let baseColorTexture, metallicRoughnessTexture: Reference?
    let metallicFactor, roughnessFactor: Double?
  }
  struct Extensions: Decodable {
    struct Unlit: Decodable {}
    enum CodingKeys: String, CodingKey { case unlit = "KHR_materials_unlit" }
    let unlit: Unlit?
  }
  let pbrMetallicRoughness: PBR?
  let normalTexture, occlusionTexture, emissiveTexture: Reference?
  let emissiveFactor: [Double]?
  let alphaMode: String?
  let alphaCutoff: Double?
  let doubleSided: Bool?
  let extensions: Extensions?
}

struct GLMaterialLoader {
  typealias UV = ViewerAsset.Texture.UV
  typealias Failure = ModelScene.Failure
  struct Map {
    let raster: AssetRaster
    let uv: [UV]
    let horizontal, vertical: ViewerAsset.Texture.Wrap
    let linear: Bool
    func triangle(_ a: Int, _ b: Int, _ c: Int) -> ViewerAsset.Texture {
      .init(
        raster, a: uv[a], b: uv[b], c: uv[c], horizontal: horizontal, vertical: vertical,
        linear: linear)
    }
  }
  struct Primitive {
    let color, emissive: ModelScene.Vector
    let alpha, cutoff, metallic, roughness, strength, normalScale: Double
    let mode: SurfaceMaterial.AlphaMode
    let unlit, doubleSided: Bool
    let base, metal, normal, emission, occlusion: Map?
    func triangle(_ i: Int, _ j: Int, _ k: Int) -> SurfaceMaterial {
      SurfaceMaterial(
        baseColor: color, emissiveFactor: emissive, alpha: alpha, cutoff: cutoff,
        metallic: metallic, roughness: roughness, occlusionStrength: strength,
        normalScale: normalScale, alphaMode: mode, unlit: unlit, doubleSided: doubleSided,
        baseColorTexture: base?.triangle(i, j, k),
        metallicRoughnessTexture: metal?.triangle(i, j, k),
        normalTexture: normal?.triangle(i, j, k), emissiveTexture: emission?.triangle(i, j, k),
        occlusionTexture: occlusion?.triangle(i, j, k))
    }
  }
  let document: GLAsset.Document
  let buffers: [Data]
  let external: [String: Data]
  private(set) var images: [Int: AssetRaster] = [:]
  private(set) var decodedPixels = 0
  mutating func image(_ index: Int) throws -> AssetRaster {
    if let cached = images[index] { return cached }
    guard let images = document.images, images.indices.contains(index) else {
      throw Failure.invalidModel
    }
    let image = images[index]
    let bytes: Data
    if let uri = image.uri, image.bufferView == nil {
      if uri.hasPrefix("data:") {
        let parts = uri.split(separator: ",", maxSplits: 1)
        guard parts.count == 2, parts[0].hasPrefix("data:image/"), parts[0].hasSuffix(";base64"),
          let decoded = Data(base64Encoded: String(parts[1]))
        else { throw Failure.invalidModel }
        bytes = decoded
      } else {
        guard let data = external[uri] else { throw Failure.missingBuffer }
        bytes = data
      }
    } else if let viewID = image.bufferView, image.uri == nil,
      document.bufferViews.indices.contains(viewID)
    {
      let view = document.bufferViews[viewID]
      let offset = view.byteOffset ?? 0
      guard buffers.indices.contains(view.buffer), offset >= 0, view.byteLength > 0,
        view.byteLength <= buffers[view.buffer].count - offset
      else { throw Failure.invalidModel }
      bytes = buffers[view.buffer].subdata(in: offset..<(offset + view.byteLength))
    } else {
      throw Failure.invalidModel
    }
    try Task.checkCancellation()
    let raster = try AssetRaster(encoded: bytes)
    decodedPixels += raster.width * raster.height
    guard decodedPixels <= 64_000_000 else { throw Failure.invalidModel }
    self.images[index] = raster
    return raster
  }
  /// UVs can be floats or normalized integers, interleaved or tightly packed.
  func coordinates(_ id: Int, count: Int) throws -> [UV] {
    guard document.accessors.indices.contains(id) else { throw Failure.invalidModel }
    let accessor = document.accessors[id]
    guard accessor.type == "VEC2", accessor.count == count,
      document.bufferViews.indices.contains(accessor.bufferView)
    else { throw Failure.invalidModel }
    let view = document.bufferViews[accessor.bufferView]
    guard buffers.indices.contains(view.buffer) else { throw Failure.invalidModel }
    let bytes = buffers[view.buffer]
    let component: Int
    switch (accessor.componentType, accessor.normalized ?? false) {
    case (5121, true): component = 1
    case (5123, true): component = 2
    case (5126, false): component = 4
    default: throw Failure.unsupportedPrimitive
    }
    let width = 2 * component
    let start = view.byteOffset ?? 0
    let offset = accessor.byteOffset ?? 0
    let stride = view.byteStride ?? width
    guard start >= 0, start <= bytes.count, view.byteLength >= width,
      view.byteLength <= bytes.count - start, offset >= 0, offset <= view.byteLength - width,
      stride >= width, count - 1 <= (view.byteLength - offset - width) / stride
    else { throw Failure.invalidModel }
    func value(_ i: Int) -> Double {
      switch component {
      case 1: return Double(bytes[i]) / 255
      case 2: return Double(Int(bytes[i]) + 256 * Int(bytes[i + 1])) / 65535
      default:
        let bits = bytes.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: i, as: UInt32.self) }
        return Double(Float(bitPattern: UInt32(littleEndian: bits)))
      }
    }
    return try (0..<count).map { index in
      let i = start + offset + index * stride
      let u = value(i)
      let v = value(i + component)
      guard u.isFinite, v.isFinite else { throw Failure.invalidModel }
      return UV(u, v)
    }
  }
  mutating func map(
    _ reference: GLMaterial.Reference?, primitive: GLAsset.Document.Primitive, count: Int
  ) throws -> Map? {
    guard let reference else { return nil }
    guard let textures = document.textures, textures.indices.contains(reference.index) else {
      throw Failure.invalidModel
    }
    let texture = textures[reference.index]
    let sampler: GLSampler?
    if let id = texture.sampler {
      guard let samplers = document.samplers, samplers.indices.contains(id) else {
        throw Failure.invalidModel
      }
      sampler = samplers[id]
    } else {
      sampler = nil
    }
    let transform = reference.extensions?.transform
    let uvSet = transform?.texCoord ?? reference.texCoord ?? 0
    guard let id = primitive.attributes["TEXCOORD_\(uvSet)"],
      let horizontal = ViewerAsset.Texture.Wrap(rawValue: sampler?.wrapS ?? 10497),
      let vertical = ViewerAsset.Texture.Wrap(rawValue: sampler?.wrapT ?? 10497)
    else { throw Failure.invalidModel }
    var uv = try coordinates(id, count: count)
    if let transform {
      let scale = transform.scale ?? [1, 1]
      let offset = transform.offset ?? [0, 0]
      guard scale.count == 2, offset.count == 2 else { throw Failure.invalidModel }
      let angle = transform.rotation ?? 0
      let x = UV(cos(angle), sin(angle)) * scale[0]
      let y = UV(-sin(angle), cos(angle)) * scale[1]
      uv = uv.map { x * $0.x + y * $0.y + UV(offset[0], offset[1]) }
    }
    let linear =
      sampler?.magFilter.map { $0 != 9728 } ?? ![9728, 9984, 9986].contains(
        sampler?.minFilter ?? 9987)
    return try Map(
      raster: image(texture.source), uv: uv, horizontal: horizontal, vertical: vertical,
      linear: linear)
  }
  mutating func prepare(_ primitive: GLAsset.Document.Primitive, count: Int) throws -> Primitive? {
    guard let id = primitive.material else { return nil }
    guard let materials = document.materials, materials.indices.contains(id) else {
      throw Failure.invalidModel
    }
    let material = materials[id]
    let pbr = material.pbrMetallicRoughness
    let base = pbr?.baseColorFactor ?? [1, 1, 1, 1]
    let glow = material.emissiveFactor ?? [0, 0, 0]
    let metallic = pbr?.metallicFactor ?? 1
    let roughness = pbr?.roughnessFactor ?? 1
    guard base.count == 4, glow.count == 3,
      (base + glow + [metallic, roughness]).allSatisfy({ (0...1).contains($0) }),
      let mode = SurfaceMaterial.AlphaMode(rawValue: material.alphaMode ?? "OPAQUE")
    else { throw Failure.invalidModel }
    let baseMap = try map(pbr?.baseColorTexture, primitive: primitive, count: count)
    let metal = try map(pbr?.metallicRoughnessTexture, primitive: primitive, count: count)
    let normal = try map(material.normalTexture, primitive: primitive, count: count)
    let emission = try map(material.emissiveTexture, primitive: primitive, count: count)
    let ao = try map(material.occlusionTexture, primitive: primitive, count: count)
    return Primitive(
      color: .init(base[0], base[1], base[2]), emissive: .init(glow[0], glow[1], glow[2]),
      alpha: base[3], cutoff: material.alphaCutoff ?? 0.5, metallic: metallic, roughness: roughness,
      strength: material.occlusionTexture?.strength ?? 1,
      normalScale: material.normalTexture?.scale ?? 1, mode: mode,
      unlit: material.extensions?.unlit != nil,
      doubleSided: material.doubleSided ?? false, base: baseMap, metal: metal, normal: normal,
      emission: emission, occlusion: ao)
  }
}

/// A face material shares decoded image storage with all other faces that
/// reference the same image, including distinct samplers and UV sets.
public struct SurfaceMaterial: Sendable {
  public typealias Vector = ModelScene.Vector
  public typealias Texture = ViewerAsset.Texture
  public enum AlphaMode: String, Sendable {
    case opaque = "OPAQUE"
    case mask = "MASK"
    case blend = "BLEND"
  }
  public let baseColor, emissiveFactor: Vector
  public let alpha, cutoff, metallic, roughness, occlusionStrength, normalScale: Double
  public let alphaMode: AlphaMode
  public let unlit, doubleSided: Bool
  public let baseColorTexture, metallicRoughnessTexture, normalTexture, emissiveTexture,
    occlusionTexture: Texture?

  private func normalize(_ vector: Vector) -> Vector {
    vector / max(1e-10, sqrt((vector * vector).sum()))
  }
  private func normal(_ face: ModelScene.Face, weights: Vector, back: Bool) -> Vector {
    let n = face.normal * (back ? -1 : 1)
    guard let map = normalTexture else { return n }
    let du = map.b - map.a
    let dv = map.c - map.a
    let determinant = du.x * dv.y - du.y * dv.x
    guard abs(determinant) > 1e-10 else { return n }
    let ab = face.b - face.a
    let ac = face.c - face.a
    let tangent = normalize((ab * dv.y - ac * du.y) / determinant)
    let bitangent = normalize((ac * du.x - ab * dv.x) / determinant)
    let local = map.sample(weights).0 * 2 - 1
    let xy = (tangent * local.x + bitangent * local.y) * normalScale
    return normalize(xy + n * local.z)
  }
  private func linear(_ rgb: Vector) -> Vector {
    func channel(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
    return Vector(channel(rgb.x), channel(rgb.y), channel(rgb.z))
  }
  private func display(_ rgb: Vector) -> Vector {
    func channel(_ v: Double) -> Double {
      v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1 / 2.4) - 0.055
    }
    return Vector(channel(rgb.x), channel(rgb.y), channel(rgb.z))
  }
  /// Cook-Torrance direct lighting with a GGX distribution and a diffuse
  /// ambient term. Metallic and roughness channels are linear, G=roughness,
  /// B=metallic. Base color and emissive maps use the sRGB transfer function.
  private func lit(
    _ albedo: Vector, weights: Vector, face: ModelScene.Face, back: Bool,
    lighting: ModelScene.Lighting, camera: ModelScene.Camera
  ) -> Vector {
    let n = normal(face, weights: weights, back: back)
    let mr = metallicRoughnessTexture?.sample(weights).0 ?? Vector(repeating: 1)
    let m = mr.z * metallic
    let r = max(0.045, mr.y * roughness)
    let ao = 1 + occlusionStrength * ((occlusionTexture?.sample(weights).0.x ?? 1) - 1)
    let origin = Vector(
      sin(camera.yaw) * cos(camera.pitch), sin(camera.pitch), cos(camera.yaw) * cos(camera.pitch))
    let point = face.a * weights.x + face.b * weights.y + face.c * weights.z
    let view = normalize(camera.target + origin * camera.distance - point)
    let nv = max(0.0001, (n * view).sum())
    let f0 = Vector(repeating: 0.04) * (1 - m) + albedo * m
    func direct(_ axis: Vector, _ strength: Double, _ tint: Vector = Vector(repeating: 1)) -> Vector
    {
      let light = normalize(axis)
      let nl = (n * light).sum()
      guard nl > 0 else { return .zero }
      let halfVector = normalize(light + view)
      let nh = max(0, (n * halfVector).sum())
      let vh = max(0, (view * halfVector).sum())
      let a2 = r * r * r * r
      let d = nh * nh * (a2 - 1) + 1
      let distribution = a2 / (Double.pi * d * d)
      let k = (r + 1) * (r + 1) / 8
      let attenuation = 1 / (4 * (nv * (1 - k) + k) * (nl * (1 - k) + k))
      let fresnel = f0 + (Vector(repeating: 1) - f0) * pow(1 - vh, 5)
      let diffuse = albedo * (Vector(repeating: 1) - fresnel) * ((1 - m) / Double.pi)
      let specular = fresnel * (distribution * attenuation)
      return tint * (diffuse + specular) * (nl * strength)
    }
    var color: Vector
    switch lighting {
    case .flat: color = albedo * ao
    case .studio:
      color = albedo * (0.4 * ao)
      color += direct(Vector(5, 5, 5), 1.1)
      color += direct(Vector(-5, 2, 3), 0.6)
      color += direct(Vector(0, 4, -5), 0.4)
    case .sunset:
      let ground = Vector(42, 24, 80) / 255
      let sky = Vector(255, 179, 122) / 255
      let hemi = ground + (sky - ground) * ((1 + n.y) / 2)
      color = hemi * albedo * (0.7 * ao)
      color += direct(Vector(5, 3, 2), 1.4, Vector(255, 138, 74) / 255)
      color += direct(Vector(-4, 2, -3), 0.4, Vector(102, 136, 204) / 255)
    }
    if let emissiveTexture {
      color += emissiveFactor * linear(emissiveTexture.sample(weights).0)
    } else {
      color += emissiveFactor
    }
    return color
  }
  func shade(
    weights: Vector, face: ModelScene.Face, back: Bool, lighting: ModelScene.Lighting,
    camera: ModelScene.Camera, texture: Texture?
  ) -> (Vector, UInt8)? {
    var albedo = baseColor
    var opacity = alpha
    if let texture {
      let sample = texture.sample(weights)
      albedo *= linear(sample.0)
      opacity *= Double(sample.1) / 255
    }
    let coverage: UInt8
    switch alphaMode {
    case .opaque: coverage = 255
    case .mask:
      guard opacity >= cutoff else { return nil }
      coverage = 255
    case .blend:
      guard opacity > 0 else { return nil }
      coverage = UInt8(clamping: Int((opacity * 255).rounded()))
      guard coverage > 0 else { return nil }
    }
    let color =
      unlit
      ? albedo
      : lit(albedo, weights: weights, face: face, back: back, lighting: lighting, camera: camera)
    return (display(color), coverage)
  }
}

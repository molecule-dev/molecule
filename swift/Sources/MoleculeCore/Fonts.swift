import Foundation

#if canImport(SwiftUI)
  import SwiftUI
  import CoreText
#endif

public enum FontRole: String, Sendable, Codable { case sans, serif, mono, icon }

public struct FontDefinition: Sendable, Decodable, Identifiable {
  public let id: String
  public let family: String
  public let role: FontRole
  public let files: [String]
  public let glyphs: [String: UInt32]

  public func glyph(named name: String) -> Character? {
    guard let code = glyphs[name], let scalar = Unicode.Scalar(code) else { return nil }
    return Character(scalar)
  }

  public static func bundled() throws -> [FontDefinition] {
    guard
      let url = Bundle.module.url(
        forResource: "catalog", withExtension: "json", subdirectory: "Resources/Fonts")
    else { throw CocoaError(.fileNoSuchFile) }
    return try JSONDecoder().decode([FontDefinition].self, from: Data(contentsOf: url))
  }

  public static func load(_ id: String) throws -> FontDefinition {
    guard let face = try bundled().first(where: { $0.id == id }) else {
      throw CocoaError(.fileNoSuchFile)
    }
    return face
  }

  public func faceURL(_ file: String) throws -> URL {
    guard files.contains(file), !file.contains("/"), !id.contains("/"), id != "..",
      let url = Bundle.module.url(
        forResource: file, withExtension: nil, subdirectory: "Resources/Fonts/" + id)
    else { throw CocoaError(.fileNoSuchFile) }
    return url
  }

  /// Variable faces support dynamic weights. A filled icon is a separate static face.
  public func preferredFace(filled: Bool = false) -> String? {
    if filled, let filledFace = files.first(where: { $0.contains("-Filled") }) { return filledFace }
    let upright = files.filter { !$0.contains("Italic") && !$0.contains("Filled") }
    return upright.first(where: { $0.contains("Variable") }) ?? upright.first(where: {
      $0.contains("Regular")
    }) ?? upright.first
  }

  #if canImport(SwiftUI)
    public func font(size: CGFloat, relativeTo style: Font.TextStyle = .body, face: String? = nil)
      throws -> Font
    {
      guard let filename = face ?? preferredFace() else { return .system(style) }
      let url = try faceURL(filename) as CFURL
      var error: Unmanaged<CFError>?
      if !CTFontManagerRegisterFontsForURL(url, .process, &error) {
        guard let failure = error?.takeRetainedValue() else {
          throw CocoaError(.fileReadCorruptFile)
        }
        if CFErrorGetCode(failure) != CTFontManagerError.alreadyRegistered.rawValue {
          throw failure
        }
      }
      guard let descriptors = CTFontManagerCreateFontDescriptorsFromURL(url) as? [CTFontDescriptor],
        let descriptor = descriptors.first
      else { throw CocoaError(.fileReadCorruptFile) }
      let name = CTFontCopyPostScriptName(CTFontCreateWithFontDescriptor(descriptor, size, nil))
      return .custom(name as String, size: size, relativeTo: style)
    }
  #endif
}

extension BondRegistry {
  public func setFont(_ definition: FontDefinition) {
    setProvider(Bond<FontDefinition>("font"), name: definition.role.rawValue, definition)
  }
  public func font(for role: FontRole) -> FontDefinition? {
    getProvider(Bond<FontDefinition>("font"), name: role.rawValue)
  }
}

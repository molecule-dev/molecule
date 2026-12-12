import Foundation

public struct CountryFlag: Sendable, Equatable {
  public let svg: String
  public let aspectRatio: Double
  public init(svg: String, aspectRatio: Double) {
    self.svg = svg
    self.aspectRatio = aspectRatio
  }
}
public struct CountryFlags: Sendable {
  public static let bond = Bond<CountryFlags>("country-flags")
  public let flags: [String: CountryFlag]
  public init(_ flags: [String: CountryFlag]) { self.flags = flags }
  public subscript(_ code: String) -> CountryFlag? { flags[code.uppercased()] }
  /// Original 3x2 artwork from country-flag-icons 1.6.20 (MIT, bundled in Resources/Flags).
  public static func standard() throws -> CountryFlags {
    var flags = [String: CountryFlag]()
    for code in ["US", "CN", "EU"] {
      guard
        let url = Bundle.module.url(
          forResource: code, withExtension: "svg", subdirectory: "Resources/Flags")
      else { throw CocoaError(.fileNoSuchFile) }
      flags[code] = CountryFlag(svg: try String(contentsOf: url, encoding: .utf8), aspectRatio: 1.5)
    }
    return CountryFlags(flags)
  }
}
extension BondRegistry {
  public func setCountryFlags(_ flags: CountryFlags?) { setProvider(CountryFlags.bond, flags) }
  public func hasCountryFlags() -> Bool { getProvider(CountryFlags.bond) != nil }
  public func getCountryFlag(_ code: String) -> CountryFlag? {
    getProvider(CountryFlags.bond)?[code]
  }
}

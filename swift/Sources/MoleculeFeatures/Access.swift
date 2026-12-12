import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct LoginBrand: Sendable {
  public enum Shape: Sendable { case round, square }
  public let name, tagline: String
  public let symbol: String?
  public var shape: Shape
  public var startToken = "primary"
  public var endToken = "secondary"
  public var wordmarkToken = "text"
  public init(_ name: String, tagline: String = "", symbol: String? = nil, shape: Shape = .round) {
    self.name = t("authBrandHeader.appName", values: ["appName": name], defaultValue: "{{appName}}")
    self.tagline = t(
      "authBrandHeader.tagline", values: ["tagline": tagline], defaultValue: "{{tagline}}")
    self.symbol = symbol?.isEmpty == false ? symbol : nil
    self.shape = shape
  }
  public func radius(for size: Double, squareRadius: Double) -> Double {
    shape == .round ? size / 2 : squareRadius
  }
}

public struct LoginSheet: Sendable {
  public enum Mode: Sendable { case login, signup }
  public enum Route: Equatable, Sendable {
    case auth(Mode)
    case upgrade(String)
  }
  public var mode: Mode
  public var captchaSolved = true
  public var authPaths: [String: Mode] = ["/login": .login, "/signup": .signup]
  public var upgradePaths: Set<String> = ["/pricing", "/billing"]
  public var canSubmit: Bool { mode == .login || captchaSolved }
  public init(_ mode: Mode = .signup) { self.mode = mode }
  public func route(_ link: String, origin: URL) -> Route? {
    guard !link.isEmpty, let url = URL(string: link, relativeTo: origin) else { return nil }
    if let target = authPaths[url.path] { return .auth(target) }
    return upgradePaths.contains(url.path) ? .upgrade(url.path) : nil
  }
  public mutating func switchMode() { mode = mode == .login ? .signup : .login }
}

public struct OAuthChoices: Sendable {
  public enum Layout: Sendable { case horizontal, vertical, grid }
  public enum Outcome: Sendable { case redirected, authenticated }
  public let providers: [String]
  public let columns: Int
  public let showLabels: Bool
  public private(set) var pending: String?
  public init(
    _ providers: [String], layout: Layout = .horizontal, columns: Int? = nil,
    showLabels: Bool = false
  ) {
    var seen = Set<String>()
    self.providers = providers.filter { !$0.isEmpty && seen.insert($0).inserted }
    self.showLabels = showLabels
    let count = max(1, self.providers.count)
    let maximum = columns.flatMap { $0 > 0 ? $0 : nil } ?? (showLabels ? 2 : 4)
    switch layout {
    case .vertical: self.columns = 1
    case .horizontal where count <= 4: self.columns = count
    default: self.columns = min(count, maximum)
    }
  }
  public static func label(_ provider: String) -> String {
    let labels = [
      "github": "GitHub", "gitlab": "GitLab", "google": "Google", "twitter": "Twitter", "x": "X",
      "apple": "Apple", "facebook": "Facebook", "microsoft": "Microsoft", "linkedin": "LinkedIn",
      "discord": "Discord", "slack": "Slack",
    ]
    if let label = labels[provider] {
      return t("oauthButtons.provider." + provider, defaultValue: label)
    }
    return t(
      "oauthButtons.provider.fallback",
      values: ["provider": provider.prefix(1).uppercased() + provider.dropFirst()],
      defaultValue: "{{provider}}")
  }
  public mutating func begin(_ id: String) -> Bool {
    guard pending == nil, providers.contains(id) else { return false }
    pending = id
    return true
  }
  public mutating func finish(_ result: Outcome?) -> String? {
    defer { pending = nil }
    return result == .authenticated ? pending : nil
  }
}

/// The marks use the same normalized 24-point coordinate space as app-oauth-logos.
/// Each layer contains a provider-owned color or inherits the current theme's text.
public struct ProviderMark: Sendable {
  public enum Segment: Sendable, Equatable {
    case move(Double, Double)
    case line(Double, Double)
    case curve(Double, Double, Double, Double, Double, Double)
    case close
  }
  public struct Layer: Sendable, Equatable {
    public let rgb: Int?
    public let opacity: Double
    public let segments: [Segment]
    fileprivate init(_ rgb: Int?, _ data: String, opacity: Double = 1) {
      self.rgb = rgb
      self.opacity = opacity
      segments = data.split(separator: ";").map { part in
        let v = part.dropFirst().split(separator: ",").compactMap { Double($0) }
        switch part.first {
        case "M": return .move(v[0], v[1])
        case "L": return .line(v[0], v[1])
        case "C": return .curve(v[0], v[1], v[2], v[3], v[4], v[5])
        default: return .close
        }
      }
    }
  }
  public let layers: [Layer]
  public let label: String
  public init?(_ provider: String, mono: Bool = false) {
    let id = provider == "x" ? "twitter" : provider
    guard let mark = Self.marks[id] else { return nil }
    label = OAuthChoices.label(provider)
    layers = mono ? mark.mono : mark.brand
  }
  private struct Mark: Sendable {
    let brand: [Layer]
    let mono: [Layer]
  }
  // Derived from packages/app/features/oauth-logos-react/src/*Logo.tsx.
  // Normalized to absolute coordinates and cubic Bézier curves.
  private static let marks: [String: Mark] = [
    "apple": Mark(
      brand: [
        Layer(
          nil,
          "M17.05,12.53;C17.03,9.76,19.31,8.43,19.41,8.37;C18.13,6.49,16.13,6.23,15.42,6.2;C13.72,6.03,12.11,7.2,11.25,7.2;C10.37,7.2,9.05,6.22,7.63,6.24;C5.77,6.27,4.05,7.32,3.09,8.99;C1.16,12.35,2.6,17.33,4.48,20.06;C5.4,21.4,6.49,22.9,7.92,22.84;C9.3,22.78,9.82,21.94,11.49,21.94;C13.15,21.94,13.63,22.84,15.09,22.81;C16.58,22.79,17.52,21.45,18.43,20.11;C19.48,18.56,19.92,17.06,19.94,16.98;C19.91,16.97,17.04,15.87,17.04,12.53;Z;M14.16,4.48;C14.91,3.56,15.42,2.29,15.28,1.02;C14.2,1.06,12.88,1.74,12.1,2.65;C11.4,3.45,10.79,4.75,10.95,5.99;C12.16,6.08,13.4,5.38,14.16,4.48;Z"
        )
      ],
      mono: [
        Layer(
          nil,
          "M17.05,12.53;C17.03,9.76,19.31,8.43,19.41,8.37;C18.13,6.49,16.13,6.23,15.42,6.2;C13.72,6.03,12.11,7.2,11.25,7.2;C10.37,7.2,9.05,6.22,7.63,6.24;C5.77,6.27,4.05,7.32,3.09,8.99;C1.16,12.35,2.6,17.33,4.48,20.06;C5.4,21.4,6.49,22.9,7.92,22.84;C9.3,22.78,9.82,21.94,11.49,21.94;C13.15,21.94,13.63,22.84,15.09,22.81;C16.58,22.79,17.52,21.45,18.43,20.11;C19.48,18.56,19.92,17.06,19.94,16.98;C19.91,16.97,17.04,15.87,17.04,12.53;Z;M14.16,4.48;C14.91,3.56,15.42,2.29,15.28,1.02;C14.2,1.06,12.88,1.74,12.1,2.65;C11.4,3.45,10.79,4.75,10.95,5.99;C12.16,6.08,13.4,5.38,14.16,4.48;Z"
        )
      ]),
    "discord": Mark(
      brand: [
        Layer(
          0x5865F2,
          "M20.317,4.3698;C18.761,3.6556,17.1189,3.1462,15.4319,2.8546;C15.4005,2.8487,15.3688,2.8637,15.3534,2.8917;C15.1424,3.267,14.9087,3.7565,14.7451,4.1412;C12.9004,3.865,11.0651,3.865,9.2583,4.1412;C9.0947,3.7479,8.8525,3.267,8.6406,2.8917;C8.6245,2.8644,8.5934,2.8497,8.5621,2.8547;C6.8749,3.1457,5.2327,3.6549,3.6769,4.3697;C3.6636,4.3754,3.6524,4.3851,3.6448,4.3974;C0.5334,9.0458,-0.319,13.5799,0.0992,18.0578;C0.1016,18.0799,0.1128,18.1002,0.1304,18.1139;C2.1832,19.6215,4.1717,20.5367,6.1233,21.1433;C6.1544,21.1526,6.1879,21.1416,6.2075,21.1157;C6.6701,20.4858,7.08,19.8189,7.4329,19.1216;C7.4427,19.1022,7.4438,19.0796,7.4358,19.0594;C7.4279,19.0392,7.4117,19.0234,7.3913,19.0159;C6.7385,18.7683,6.117,18.4664,5.5191,18.1236;C5.497,18.1106,5.4828,18.0874,5.4812,18.0618;C5.4797,18.0361,5.4911,18.0114,5.5115,17.9959;C5.6373,17.9016,5.7632,17.8036,5.8833,17.7045;C5.9051,17.6865,5.9351,17.6825,5.9609,17.694;C9.8887,19.4873,14.1409,19.4873,18.0223,17.694;C18.0481,17.6817,18.0787,17.6854,18.1008,17.7035;C18.221,17.8025,18.3468,17.9016,18.4736,17.9959;C18.4941,18.0113,18.5056,18.0359,18.5043,18.0615;C18.5029,18.0871,18.489,18.1103,18.467,18.1235;C17.8689,18.4728,17.2423,18.771,16.594,19.0149;C16.5736,19.0227,16.5576,19.0388,16.5498,19.0591;C16.542,19.0795,16.5433,19.1022,16.5533,19.1216;C16.9137,19.8196,17.3252,20.4844,17.7783,21.1148;C17.7973,21.1415,17.8312,21.153,17.8625,21.1434;C19.8235,20.5367,21.812,19.6215,23.8648,18.114;C23.8827,18.101,23.8941,18.0808,23.8961,18.0588;C24.3965,12.8818,23.0579,8.3849,20.3476,4.3984;C20.3409,4.3854,20.3299,4.3753,20.3164,4.3698;Z;M8.02,15.3312;C6.8375,15.3312,5.8631,14.2455,5.8631,12.9122;C5.8631,11.579,6.8186,10.4933,8.0201,10.4933;C9.2309,10.4933,10.1958,11.5885,10.1769,12.9123;C10.1769,14.2455,9.2214,15.3312,8.02,15.3312;Z;M15.9948,15.3312;C14.8123,15.3312,13.8379,14.2455,13.8379,12.9122;C13.8379,11.579,14.7933,10.4933,15.9948,10.4933;C17.2056,10.4933,18.1705,11.5885,18.1516,12.9123;C18.1516,14.2455,17.2056,15.3312,15.9948,15.3312;Z"
        )
      ],
      mono: [
        Layer(
          nil,
          "M20.317,4.3698;C18.761,3.6556,17.1189,3.1462,15.4319,2.8546;C15.4005,2.8487,15.3688,2.8637,15.3534,2.8917;C15.1424,3.267,14.9087,3.7565,14.7451,4.1412;C12.9004,3.865,11.0651,3.865,9.2583,4.1412;C9.0947,3.7479,8.8525,3.267,8.6406,2.8917;C8.6245,2.8644,8.5934,2.8497,8.5621,2.8547;C6.8749,3.1457,5.2327,3.6549,3.6769,4.3697;C3.6636,4.3754,3.6524,4.3851,3.6448,4.3974;C0.5334,9.0458,-0.319,13.5799,0.0992,18.0578;C0.1016,18.0799,0.1128,18.1002,0.1304,18.1139;C2.1832,19.6215,4.1717,20.5367,6.1233,21.1433;C6.1544,21.1526,6.1879,21.1416,6.2075,21.1157;C6.6701,20.4858,7.08,19.8189,7.4329,19.1216;C7.4427,19.1022,7.4438,19.0796,7.4358,19.0594;C7.4279,19.0392,7.4117,19.0234,7.3913,19.0159;C6.7385,18.7683,6.117,18.4664,5.5191,18.1236;C5.497,18.1106,5.4828,18.0874,5.4812,18.0618;C5.4797,18.0361,5.4911,18.0114,5.5115,17.9959;C5.6373,17.9016,5.7632,17.8036,5.8833,17.7045;C5.9051,17.6865,5.9351,17.6825,5.9609,17.694;C9.8887,19.4873,14.1409,19.4873,18.0223,17.694;C18.0481,17.6817,18.0787,17.6854,18.1008,17.7035;C18.221,17.8025,18.3468,17.9016,18.4736,17.9959;C18.4941,18.0113,18.5056,18.0359,18.5043,18.0615;C18.5029,18.0871,18.489,18.1103,18.467,18.1235;C17.8689,18.4728,17.2423,18.771,16.594,19.0149;C16.5736,19.0227,16.5576,19.0388,16.5498,19.0591;C16.542,19.0795,16.5433,19.1022,16.5533,19.1216;C16.9137,19.8196,17.3252,20.4844,17.7783,21.1148;C17.7973,21.1415,17.8312,21.153,17.8625,21.1434;C19.8235,20.5367,21.812,19.6215,23.8648,18.114;C23.8827,18.101,23.8941,18.0808,23.8961,18.0588;C24.3965,12.8818,23.0579,8.3849,20.3476,4.3984;C20.3409,4.3854,20.3299,4.3753,20.3164,4.3698;Z;M8.02,15.3312;C6.8375,15.3312,5.8631,14.2455,5.8631,12.9122;C5.8631,11.579,6.8186,10.4933,8.0201,10.4933;C9.2309,10.4933,10.1958,11.5885,10.1769,12.9123;C10.1769,14.2455,9.2214,15.3312,8.02,15.3312;Z;M15.9948,15.3312;C14.8123,15.3312,13.8379,14.2455,13.8379,12.9122;C13.8379,11.579,14.7933,10.4933,15.9948,10.4933;C17.2056,10.4933,18.1705,11.5885,18.1516,12.9123;C18.1516,14.2455,17.2056,15.3312,15.9948,15.3312;Z"
        )
      ]),
    "facebook": Mark(
      brand: [
        Layer(
          0x1877F2,
          "M22,12;C22,6.477,17.523,2,12,2;C6.477,2,2,6.477,2,12;C2,16.991,5.657,21.128,10.438,21.878;L10.438,14.891;L7.898,14.891;L7.898,12;L10.438,12;L10.438,9.797;C10.438,7.291,11.93,5.907,14.215,5.907;C15.309,5.907,16.453,6.102,16.453,6.102;L16.453,8.562;L15.19,8.562;C13.947,8.562,13.56,9.333,13.56,10.124;L13.56,12;L16.333,12;L15.89,14.89;L13.56,14.89;L13.56,21.878;C18.343,21.128,22,16.991,22,12;Z"
        ),
        Layer(
          0xffffff,
          "M13.397,20.997;L13.397,12.801;L16.162,12.801;L16.573,9.592;L13.397,9.592;L13.397,7.548;C13.397,6.622,13.655,5.988,14.984,5.988;L16.668,5.988;L16.668,3.127;C15.8486,3.0392,15.025,2.9968,14.201,3;C11.757,3,10.079,4.492,10.079,7.231;L10.079,9.586;L7.332,9.586;L7.332,12.795;L10.085,12.795;L10.085,20.997;L13.397,20.997;Z"
        ),
      ],
      mono: [
        Layer(
          nil,
          "M13.397,20.997;L13.397,12.801;L16.162,12.801;L16.573,9.592;L13.397,9.592;L13.397,7.548;C13.397,6.622,13.655,5.988,14.984,5.988;L16.668,5.988;L16.668,3.127;C15.8486,3.0392,15.025,2.9968,14.201,3;C11.757,3,10.079,4.492,10.079,7.231;L10.079,9.586;L7.332,9.586;L7.332,12.795;L10.085,12.795;L10.085,20.997;L13.397,20.997;Z"
        )
      ]),
    "github": Mark(
      brand: [
        Layer(
          nil,
          "M12,0;C5.37,0,0,5.37,0,12;C0,17.31,3.435,21.795,8.205,23.385;C8.805,23.49,9.03,23.13,9.03,22.815;C9.03,22.53,9.015,21.585,9.015,20.58;C6,21.135,5.22,19.845,4.98,19.17;C4.845,18.825,4.26,17.76,3.75,17.475;C3.33,17.25,2.73,16.695,3.735,16.68;C4.68,16.665,5.355,17.55,5.58,17.91;C6.66,19.725,8.385,19.215,9.075,18.9;C9.18,18.12,9.495,17.595,9.84,17.295;C7.17,16.995,4.38,15.96,4.38,11.37;C4.38,10.065,4.845,8.985,5.61,8.145;C5.49,7.845,5.07,6.615,5.73,4.965;C5.73,4.965,6.735,4.65,9.03,6.195;C9.99,5.925,11.01,5.79,12.03,5.79;C13.05,5.79,14.07,5.925,15.03,6.195;C17.325,4.635,18.33,4.965,18.33,4.965;C18.99,6.615,18.57,7.845,18.45,8.145;C19.215,8.985,19.68,10.05,19.68,11.37;C19.68,15.975,16.875,16.995,14.205,17.295;C14.64,17.67,15.015,18.39,15.015,19.515;C15.015,21.12,15,22.41,15,22.815;C15,23.13,15.225,23.505,15.825,23.385;C20.7096,21.7359,23.9985,17.1555,24,12;C24,5.37,18.63,0,12,0;Z"
        )
      ],
      mono: [
        Layer(
          nil,
          "M12,0;C5.37,0,0,5.37,0,12;C0,17.31,3.435,21.795,8.205,23.385;C8.805,23.49,9.03,23.13,9.03,22.815;C9.03,22.53,9.015,21.585,9.015,20.58;C6,21.135,5.22,19.845,4.98,19.17;C4.845,18.825,4.26,17.76,3.75,17.475;C3.33,17.25,2.73,16.695,3.735,16.68;C4.68,16.665,5.355,17.55,5.58,17.91;C6.66,19.725,8.385,19.215,9.075,18.9;C9.18,18.12,9.495,17.595,9.84,17.295;C7.17,16.995,4.38,15.96,4.38,11.37;C4.38,10.065,4.845,8.985,5.61,8.145;C5.49,7.845,5.07,6.615,5.73,4.965;C5.73,4.965,6.735,4.65,9.03,6.195;C9.99,5.925,11.01,5.79,12.03,5.79;C13.05,5.79,14.07,5.925,15.03,6.195;C17.325,4.635,18.33,4.965,18.33,4.965;C18.99,6.615,18.57,7.845,18.45,8.145;C19.215,8.985,19.68,10.05,19.68,11.37;C19.68,15.975,16.875,16.995,14.205,17.295;C14.64,17.67,15.015,18.39,15.015,19.515;C15.015,21.12,15,22.41,15,22.815;C15,23.13,15.225,23.505,15.825,23.385;C20.7096,21.7359,23.9985,17.1555,24,12;C24,5.37,18.63,0,12,0;Z"
        )
      ]),
    "gitlab": Mark(
      brand: [
        Layer(0xE24329, "M12,21.42;L16.212,8.46;L7.788,8.46;Z"),
        Layer(0xFCA326, "M12,21.42;L7.788,8.46;L1.883,8.46;Z"),
        Layer(
          0xE24329,
          "M1.883,8.46;L0.605,12.39;C0.4889,12.7482,0.6164,13.1405,0.921,13.362;L12,21.42;Z"),
        Layer(
          0xFC6D26,
          "M1.883,8.46;L7.788,8.46;L5.25,0.639;C5.1914,0.4623,5.0261,0.3431,4.84,0.3431;C4.6539,0.3431,4.4886,0.4623,4.43,0.639;Z"
        ), Layer(0xFCA326, "M12,21.42;L16.212,8.46;L22.117,8.46;Z"),
        Layer(
          0xE24329,
          "M22.117,8.46;L23.395,12.39;C23.5111,12.7482,23.3836,13.1405,23.079,13.362;L12,21.42;Z"),
        Layer(
          0xFC6D26,
          "M22.117,8.46;L16.212,8.46;L18.75,0.639;C18.8086,0.4623,18.9739,0.3431,19.16,0.3431;C19.3461,0.3431,19.5114,0.4623,19.57,0.639;Z"
        ),
      ],
      mono: [
        Layer(
          nil,
          "M23.955,13.587;L22.613,9.452;L19.949,1.263;C19.8883,1.0751,19.7134,0.9478,19.516,0.9478;C19.3186,0.9478,19.1437,1.0751,19.083,1.263;L16.419,9.45;L7.582,9.45;L4.916,1.263;C4.8553,1.0751,4.6804,0.9478,4.483,0.9478;C4.2856,0.9478,4.1107,1.0751,4.05,1.263;L1.386,9.452;L0.045,13.587;C-0.0802,13.9696,0.0555,14.3892,0.381,14.626;L12,22.928;L23.62,14.626;C23.9451,14.3889,24.0804,13.9693,23.955,13.587;Z"
        )
      ]),
    "google": Mark(
      brand: [
        Layer(
          0x4285F4,
          "M22.56,12.25;C22.56,11.47,22.49,10.72,22.36,10;L12,10;L12,14.26;L17.92,14.26;C17.6713,15.6209,16.8763,16.8206,15.72,17.58;L15.72,20.35;L19.29,20.35;C21.37,18.43,22.57,15.61,22.57,12.25;Z"
        ),
        Layer(
          0x34A853,
          "M12,23;C14.97,23,17.46,22.02,19.28,20.34;L15.71,17.57;C14.73,18.23,13.48,18.63,12,18.63;C9.14,18.63,6.71,16.7,5.84,14.1;L2.18,14.1;L2.18,16.94;C3.99,20.53,7.7,23,12,23;Z"
        ),
        Layer(
          0xFBBC05,
          "M5.84,14.09;C5.62,13.43,5.49,12.73,5.49,12;C5.49,11.27,5.62,10.57,5.84,9.91;L5.84,7.07;L2.18,7.07;C1.43,8.55,1,10.22,1,12;C1,13.78,1.43,15.45,2.18,16.93;L5.03,14.71;L5.84,14.09;Z"
        ),
        Layer(
          0xEA4335,
          "M12,5.38;C13.62,5.38,15.06,5.94,16.21,7.02;L19.36,3.87;C17.45,2.09,14.97,1,12,1;C7.7,1,3.99,3.47,2.18,7.07;L5.84,9.91;C6.71,7.31,9.14,5.38,12,5.38;Z"
        ),
      ],
      mono: [
        Layer(
          nil,
          "M12,10.999;L22.8,10.999;C22.9,11.699,23,12.299,23,12.999;C23,18.499,19.3,22.999,12,22.999;C5.9,22.999,1,18.099,1,11.999;C1,5.899,5.9,1,12,1;C15,1,17.5,2.1,19.4,3.9;L16.4,6.9;C15.6,6.1,14.2,5.1,12,5.1;C8.1,5.1,4.9,8.4,4.9,12;C4.9,15.6,8.1,18.9,12,18.9;C16.5,18.9,18.2,15.7,18.5,14;L12,14;L12,11;Z"
        )
      ]),
    "linkedin": Mark(
      brand: [
        Layer(
          0x0A66C2,
          "M20.452,20.452;L16.898,20.452;L16.898,14.883;C16.898,13.555,16.871,11.846,15.046,11.846;C13.193,11.846,12.91,13.291,12.91,14.785;L12.91,20.452;L9.356,20.452;L9.356,9;L12.77,9;L12.77,10.561;L12.816,10.561;C13.293,9.661,14.453,8.711,16.186,8.711;C19.787,8.711,20.453,11.081,20.453,14.166;L20.453,20.452;Z;M5.337,7.433;C4.7894,7.4333,4.2642,7.2157,3.8772,6.8283;C3.4902,6.441,3.2732,5.9156,3.274,5.368;C3.2751,4.2289,4.1992,3.3063,5.3383,3.307;C6.4774,3.3077,7.4004,4.2316,7.4,5.3707;C7.3996,6.5098,6.4761,7.433,5.337,7.433;Z;M7.119,20.453;L3.555,20.453;L3.555,9;L7.119,9;L7.119,20.452;Z;M22.225,0;L1.771,0;C0.792,0,0,0.774,0,1.729;L0,22.271;C0,23.227,0.792,24,1.771,24;L22.222,24;C23.2,24,24,23.227,24,22.271;L24,1.729;C24,0.774,23.2,0,22.222,0;L22.225,0;Z"
        )
      ],
      mono: [
        Layer(
          nil,
          "M6.94,5;C6.94,6.1046,6.0446,7,4.94,7;C3.8354,7,2.94,6.1046,2.94,5;C2.94,3.8954,3.8354,3,4.94,3;C6.0446,3,6.94,3.8954,6.94,5;Z;M7,8.48;L3,8.48;L3,21;L7,21;L7,8.48;Z;M13.32,8.48;L9.34,8.48;L9.34,21;L13.28,21;L13.28,14.43;C13.28,10.77,18.05,10.43,18.05,14.43;L18.05,21;L22,21;L22,13.07;C22,6.9,14.94,7.13,13.28,10.16;L13.32,8.48;Z"
        )
      ]),
    "microsoft": Mark(
      brand: [
        Layer(0xF25022, "M2,2;L11,2;L11,11;L2,11;Z"),
        Layer(0x7FBA00, "M13,2;L22,2;L22,11;L13,11;Z"),
        Layer(0x00A4EF, "M2,13;L11,13;L11,22;L2,22;Z"),
        Layer(0xFFB900, "M13,13;L22,13;L22,22;L13,22;Z"),
      ],
      mono: [
        Layer(nil, "M2,2;L11,2;L11,11;L2,11;Z"),
        Layer(nil, "M13,2;L22,2;L22,11;L13,11;Z", opacity: 0.85),
        Layer(nil, "M2,13;L11,13;L11,22;L2,22;Z", opacity: 0.75),
        Layer(nil, "M13,13;L22,13;L22,22;L13,22;Z", opacity: 0.6),
      ]),
    "slack": Mark(
      brand: [
        Layer(
          0x36C5F0,
          "M8.834,5.042;C7.4437,5.0382,6.3174,3.9123,6.313,2.522;C6.3163,1.1309,7.4429,0.0038,8.834,0;C10.2253,0.0033,11.3523,1.1307,11.355,2.522;L11.355,5.042;L8.834,5.042;Z;M8.834,6.313;C10.2249,6.3163,11.3517,7.4431,11.355,8.834;C11.3517,10.2249,10.2249,11.3517,8.834,11.355;L2.522,11.355;C1.1309,11.3517,0.0038,10.2251,0,8.834;C0.0038,7.4429,1.1309,6.3163,2.522,6.313;L8.834,6.313;Z"
        ),
        Layer(
          0x2EB67D,
          "M18.958,8.834;C18.9618,7.4437,20.0877,6.3174,21.478,6.313;C22.8691,6.3163,23.9962,7.4429,24,8.834;C23.9967,10.2253,22.8693,11.3523,21.478,11.355;L18.958,11.355;L18.958,8.834;Z;M17.687,8.834;C17.6837,10.2249,16.5569,11.3517,15.166,11.355;C13.7751,11.3517,12.6483,10.2249,12.645,8.834;L12.645,2.522;C12.6483,1.1309,13.7749,0.0038,15.166,0;C16.5571,0.0038,17.6837,1.1309,17.687,2.522;L17.687,8.834;Z"
        ),
        Layer(
          0xECB22E,
          "M15.166,18.958;C16.5563,18.9618,17.6826,20.0877,17.687,21.478;C17.6837,22.8691,16.5571,23.9962,15.166,24;C13.7747,23.9967,12.6477,22.8693,12.645,21.478;L12.645,18.958;L15.166,18.958;Z;M15.166,17.687;C13.7751,17.6837,12.6483,16.5569,12.645,15.166;C12.6483,13.7751,13.7751,12.6483,15.166,12.645;L21.478,12.645;C22.8691,12.6483,23.9962,13.7749,24,15.166;C23.9962,16.5571,22.8691,17.6837,21.478,17.687;L15.166,17.687;Z"
        ),
        Layer(
          0xE01E5A,
          "M5.042,15.165;C5.0393,16.5561,3.9131,17.6836,2.522,17.688;C1.1301,17.6847,0.0027,16.5569,0,15.165;C0.0039,13.7741,1.1311,12.6477,2.522,12.645;L5.042,12.645;L5.042,15.165;Z;M6.313,15.165;C6.3168,13.7744,7.4434,12.6483,8.834,12.645;C10.2246,12.6483,11.3512,13.7744,11.355,15.165;L11.355,21.478;C11.3517,22.8691,10.2251,23.9962,8.834,24;C7.4429,23.9962,6.3163,22.8691,6.313,21.478;L6.313,15.165;Z"
        ),
      ],
      mono: [
        Layer(
          nil,
          "M8.834,5.042;C7.4437,5.0382,6.3174,3.9123,6.313,2.522;C6.3163,1.1309,7.4429,0.0038,8.834,0;C10.2253,0.0033,11.3523,1.1307,11.355,2.522;L11.355,5.042;L8.834,5.042;Z;M8.834,6.313;C10.2249,6.3163,11.3517,7.4431,11.355,8.834;C11.3517,10.2249,10.2249,11.3517,8.834,11.355;L2.522,11.355;C1.1309,11.3517,0.0038,10.2251,0,8.834;C0.0038,7.4429,1.1309,6.3163,2.522,6.313;L8.834,6.313;Z"
        ),
        Layer(
          nil,
          "M18.958,8.834;C18.9618,7.4437,20.0877,6.3174,21.478,6.313;C22.8691,6.3163,23.9962,7.4429,24,8.834;C23.9967,10.2253,22.8693,11.3523,21.478,11.355;L18.958,11.355;L18.958,8.834;Z;M17.687,8.834;C17.6837,10.2249,16.5569,11.3517,15.166,11.355;C13.7751,11.3517,12.6483,10.2249,12.645,8.834;L12.645,2.522;C12.6483,1.1309,13.7749,0.0038,15.166,0;C16.5571,0.0038,17.6837,1.1309,17.687,2.522;L17.687,8.834;Z"
        ),
        Layer(
          nil,
          "M15.166,18.958;C16.5563,18.9618,17.6826,20.0877,17.687,21.478;C17.6837,22.8691,16.5571,23.9962,15.166,24;C13.7747,23.9967,12.6477,22.8693,12.645,21.478;L12.645,18.958;L15.166,18.958;Z;M15.166,17.687;C13.7751,17.6837,12.6483,16.5569,12.645,15.166;C12.6483,13.7751,13.7751,12.6483,15.166,12.645;L21.478,12.645;C22.8691,12.6483,23.9962,13.7749,24,15.166;C23.9962,16.5571,22.8691,17.6837,21.478,17.687;L15.166,17.687;Z"
        ),
        Layer(
          nil,
          "M5.042,15.165;C5.0393,16.5561,3.9131,17.6836,2.522,17.688;C1.1301,17.6847,0.0027,16.5569,0,15.165;C0.0039,13.7741,1.1311,12.6477,2.522,12.645;L5.042,12.645;L5.042,15.165;Z;M6.313,15.165;C6.3168,13.7744,7.4434,12.6483,8.834,12.645;C10.2246,12.6483,11.3512,13.7744,11.355,15.165;L11.355,21.478;C11.3517,22.8691,10.2251,23.9962,8.834,24;C7.4429,23.9962,6.3163,22.8691,6.313,21.478;L6.313,15.165;Z"
        ),
      ]),
    "twitter": Mark(
      brand: [
        Layer(
          nil,
          "M18.244,2.25;L21.552,2.25;L14.325,10.51;L22.827,21.75;L16.17,21.75;L10.956,14.933;L4.99,21.75;L1.68,21.75;L9.41,12.915;L1.254,2.25;L8.08,2.25;L12.793,8.481;Z;M17.083,19.77;L18.916,19.77;L7.084,4.126;L5.117,4.126;Z"
        )
      ],
      mono: [
        Layer(
          nil,
          "M18.244,2.25;L21.552,2.25;L14.325,10.51;L22.827,21.75;L16.17,21.75;L10.956,14.933;L4.99,21.75;L1.68,21.75;L9.41,12.915;L1.254,2.25;L8.08,2.25;L12.793,8.481;Z;M17.083,19.77;L18.916,19.77;L7.084,4.126;L5.117,4.126;Z"
        )
      ]),
  ]
}

public struct OnboardingFlow: Sendable {
  public struct Step: Identifiable, Sendable {
    public let id, title, body: String
    public init(id: String, title: String, body: String) {
      self.id = id
      self.title = title
      self.body = body
    }
  }
  public let steps: [Step]
  public let allowSkip: Bool
  public private(set) var index: Int
  public private(set) var closed: Bool
  public init(_ steps: [Step], allowSkip: Bool = true, start: Int = 0) {
    self.steps = steps
    self.allowSkip = allowSkip
    index = max(0, min(steps.count - 1, start))
    closed = steps.isEmpty
  }
  public var current: Step? { closed ? nil : steps[index] }
  public var last: Bool { index == steps.count - 1 }
  public var canSkip: Bool { !closed && allowSkip && !last }
  public mutating func previous() { if !closed { index = max(0, index - 1) } }
  public mutating func skip() { if canSkip { closed = true } }
  /// Returns true only on the transition to successful completion.
  public mutating func next() -> Bool {
    guard !closed else { return false }
    if last {
      closed = true
      return true
    }
    index += 1
    return false
  }
}

public struct NotificationPanel: Sendable {
  public var items: [NotificationStream.Item]
  public var error: String?
  public init(_ items: [NotificationStream.Item], error: String? = nil) {
    self.items = items
    self.error = error
  }
  public var unread: Int { items.filter(\.unread).count }
  public mutating func markRead(id: String? = nil) {
    for index in items.indices where id == nil || items[index].id == id {
      items[index].unread = false
    }
  }
}

public struct NotificationPager: Sendable {
  public enum Filter: String, CaseIterable, Sendable { case all, unread, mentions }
  public struct Query: Sendable, Equatable {
    public let filter: Filter
    public let offset, limit: Int
    fileprivate let requestID = UUID()
    public var parameters: [URLQueryItem] {
      var params = [
        URLQueryItem(name: "limit", value: String(limit)),
        URLQueryItem(name: "offset", value: String(offset)),
      ]
      if filter == .unread { params.append(.init(name: "read", value: "false")) }
      if filter == .mentions { params.append(.init(name: "type", value: "mention")) }
      return params
    }
  }
  public struct Result: Decodable, Sendable {
    public struct Row: Decodable, Sendable {
      public struct Info: Decodable, Sendable { public let href: String? }
      public let id, type, title, body, createdAt: String
      public let read: Bool
      public let data: Info?
      public func item(icons: [String: String]) -> NotificationStream.Item {
        let defaults = [
          "system": "megaphone", "message": "message", "mention": "at",
          "alert": "exclamationmark.triangle", "reminder": "clock", "comment": "text.bubble",
          "follow": "person.badge.plus", "like": "heart", "invite": "envelope",
          "payment": "creditcard", "shipment": "shippingbox", "status": "info.circle",
        ]
        let destination = data?.href.flatMap { $0.isEmpty ? nil : URL(string: $0) }
        return .init(
          id: id, icon: icons[type] ?? defaults[type] ?? "bell", title: title, body: body,
          createdAt: createdAt, destination: destination, unread: !read)
      }
    }
    public let items: [Row]
    public let total, offset, limit: Int
  }

  /// Supply the app's authenticated HTTP transport for the notification resource.
  public struct Client: Sendable {
    public let endpoint, readAllEndpoint: URL
    public let transport: any HTTPTransport
    public init(
      baseURL: URL, transport: any HTTPTransport, endpoint: URL? = nil, readAllEndpoint: URL? = nil
    ) {
      self.endpoint = endpoint ?? baseURL.appendingPathComponent("notifications")
      self.readAllEndpoint =
        readAllEndpoint ?? baseURL.appendingPathComponent("notifications/read-all")
      self.transport = transport
    }
    public func fetch(_ query: Query) async throws -> Result {
      let request = URLRequest(url: endpoint.appending(queryItems: query.parameters))
      let response = try await transport.send(request)
      guard (200...299).contains(response.status) else { throw URLError(.badServerResponse) }
      let payload = try JSONDecoder().decode(Result.self, from: response.data)
      guard payload.total >= 0, payload.offset == query.offset, payload.limit == query.limit else {
        throw URLError(.cannotParseResponse)
      }
      return payload
    }
    public func markAllRead() async throws {
      var request = URLRequest(url: readAllEndpoint)
      request.httpMethod = "POST"
      let reply = try await transport.send(request)
      guard (200...299).contains(reply.status) else { throw URLError(.badServerResponse) }
    }
  }
  public private(set) var query: Query
  public private(set) var panel = NotificationPanel([])
  public private(set) var loading = true
  public private(set) var total = 0
  public var icons: [String: String]
  public init(pageSize: Int = 20, icons: [String: String] = [:]) {
    query = Query(filter: .all, offset: 0, limit: max(1, pageSize))
    self.icons = icons
  }
  public var page: Int { query.offset / query.limit + 1 }
  public var pageCount: Int { max(0, total - 1) / query.limit + 1 }
  public var hasNext: Bool { page < pageCount }
  private mutating func request(_ filter: Filter, _ offset: Int) {
    query = Query(filter: filter, offset: offset, limit: query.limit)
    loading = true
    panel.error = nil
  }
  public mutating func select(_ filter: Filter) {
    if query.filter != filter || query.offset != 0 { request(filter, 0) }
  }
  public mutating func next() { if hasNext { request(query.filter, query.offset + query.limit) } }
  public mutating func previous() {
    if query.offset > 0 { request(query.filter, query.offset - query.limit) }
  }
  public mutating func reload() { request(query.filter, query.offset) }
  public mutating func receive(_ page: Result, for key: Query) {
    guard key == query else { return }
    loading = false
    total = page.total
    panel = NotificationPanel(page.items.map { $0.item(icons: icons) })
  }
  public mutating func fail(_ error: Error, for key: Query) {
    guard key == query else { return }
    loading = false
    total = 0
    panel = NotificationPanel([], error: error.localizedDescription)
  }
}

/// Explicitly handle thrown root loading errors. Swift traps are not recoverable exceptions.
public struct RootRecovery: Sendable {
  public let message: String
  public let context: String
  public init(context: String) {
    self.context = context
    message = t("error.unknown", defaultValue: "An unexpected error occurred.")
  }
  public func report(_ error: any Error, to logger: any Logging) async {
    // Darwin may bridge a Swift URLError to NSError at an existential boundary.
    let category =
      (error as NSError).domain == NSURLErrorDomain
      ? String(describing: URLError.self) : String(describing: type(of: error))
    await logger.log(.error, category, context: ["component": context])
  }
}

public struct ManagedFeature: Sendable {
  public enum Kind: String, Sendable { case boolean, multivariate, percentage, string }
  public struct Environment: Identifiable, Sendable {
    public let id, label: String
    public fileprivate(set) var enabled: Bool
    public let rollout: Int?
    public init(id: String, label: String, enabled: Bool, rollout: Int? = nil) {
      self.id = id
      self.label = label
      self.enabled = enabled
      self.rollout = rollout
    }
  }
  public let key, name: String
  public let description: String?
  public let kind: Kind
  public private(set) var environments: [Environment]
  public init(
    key: String, name: String, description: String? = nil, kind: Kind, environments: [Environment]
  ) {
    self.key = key
    self.name = name
    self.description = description
    self.kind = kind
    self.environments = environments
  }
  public func percentage(_ environment: Environment) -> Int? {
    kind == .percentage ? environment.rollout : nil
  }
  public mutating func set(_ id: String, enabled: Bool) -> Bool {
    guard let index = environments.firstIndex(where: { $0.id == id }),
      environments[index].enabled != enabled
    else { return false }
    environments[index].enabled = enabled
    return true
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeAuthBrandHeader<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let brand: LoginBrand?
    private let content: Content
    public init(_ brand: LoginBrand) where Content == EmptyView {
      self.brand = brand
      content = EmptyView()
    }
    public init(@ViewBuilder content: () -> Content) {
      self.brand = nil
      self.content = content()
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let brand {
          if let symbol = brand.symbol {
            let size = theme.spacingScale["xxxl"] ?? theme.spacing
            Image(systemName: symbol).font(theme.headingFont)
              .foregroundStyle(theme.color("textInverse"))
              .frame(width: size, height: size)
              .background(
                LinearGradient(
                  colors: [theme.color(brand.startToken), theme.color(brand.endToken)],
                  startPoint: .topLeading, endPoint: .bottomTrailing),
                in: RoundedRectangle(
                  cornerRadius: brand.radius(for: size, squareRadius: theme.radius))
              )
              .accessibilityHidden(true)
          }
          Text(brand.name).font(theme.headingFont).foregroundStyle(theme.color(brand.wordmarkToken))
            .accessibilityAddTraits(.isHeader)
          if !brand.tagline.isEmpty { Text(brand.tagline) }
        } else {
          content
        }
      }
      .multilineTextAlignment(.center)
    }
  }

  extension ProviderMark.Layer {
    fileprivate func color(theme: MoleculeTheme) -> Color {
      guard let rgb else { return theme.color("text").opacity(opacity) }
      return Color(
        .sRGB, red: Double((rgb >> 16) & 255) / 255, green: Double((rgb >> 8) & 255) / 255,
        blue: Double(rgb & 255) / 255, opacity: opacity)
    }

    fileprivate func path(size: CGFloat) -> Path {
      let factor = size / 24
      func point(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: x * factor, y: y * factor) }
      return Path { path in
        for segment in segments {
          switch segment {
          case .move(let x, let y): path.move(to: point(x, y))
          case .line(let x, let y): path.addLine(to: point(x, y))
          case .curve(let a, let b, let c, let d, let x, let y):
            path.addCurve(to: point(x, y), control1: point(a, b), control2: point(c, d))
          case .close: path.closeSubpath()
          }
        }
      }
    }
  }

  public struct MoleculeOAuthLogo<Fallback: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let mark: ProviderMark?
    private let size: CGFloat
    private let label: String?
    private let fallback: Fallback
    public init(
      _ provider: String, size: CGFloat = 20, mono: Bool = false, label: String? = nil,
      @ViewBuilder fallback: () -> Fallback = { EmptyView() }
    ) {
      self.mark = ProviderMark(provider, mono: mono)
      self.size = size
      self.label = label
      self.fallback = fallback()
    }
    public var body: some View {
      if let mark {
        ZStack {
          ForEach(mark.layers.indices, id: \.self) { i in
            mark.layers[i].path(size: size).fill(mark.layers[i].color(theme: theme))
          }
        }
        .frame(width: size, height: size)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label ?? mark.label)
        .accessibilityHidden(label == "")
      } else {
        fallback
      }
    }
  }

  public struct MoleculeOAuthButtons: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var choices: OAuthChoices
    private let mono: Bool
    private let iconSize: CGFloat
    private let select: @MainActor (String) async throws -> OAuthChoices.Outcome
    private let success: (String) -> Void
    private let failure: (any Error) -> Void
    public init(
      _ choices: Binding<OAuthChoices>, mono: Bool = false, iconSize: CGFloat = 30,
      onSelect: @escaping @MainActor (String) async throws -> OAuthChoices.Outcome,
      onSuccess: @escaping (String) -> Void = { _ in }, onFailure: @escaping (any Error) -> Void
    ) {
      _choices = choices
      self.mono = mono
      self.iconSize = iconSize
      select = onSelect
      success = onSuccess
      failure = onFailure
    }

    private func start(_ id: String) {
      guard choices.begin(id) else { return }
      Task { @MainActor in
        do {
          let outcome = try await select(id)
          if let completed = choices.finish(outcome) { success(completed) }
        } catch {
          _ = choices.finish(nil)
          failure(error)
        }
      }
    }
    public var body: some View {
      if !choices.providers.isEmpty {
        LazyVGrid(
          columns: Array(
            repeating: GridItem(.flexible(), spacing: theme.spacing), count: choices.columns),
          spacing: theme.spacing
        ) {
          ForEach(choices.providers, id: \.self) { provider in
            let label = t(
              "oauthButtons.continueWith", values: ["provider": OAuthChoices.label(provider)],
              defaultValue: "Continue with {{provider}}")
            Button {
              start(provider)
            } label: {
              HStack(spacing: theme.spacing) {
                if choices.pending == provider {
                  ProgressView()
                } else {
                  MoleculeOAuthLogo(provider, size: iconSize, mono: mono) {
                    Text(OAuthChoices.label(provider))
                  }
                }
                if choices.showLabels { Text(label) }
              }
            }
            .disabled(choices.pending != nil)
            .accessibilityLabel(label)
            .accessibilityIdentifier("oauth-" + provider)
          }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(
          t("oauthButtons.groupLabel", defaultValue: "Continue with another account"))
      }
    }
  }

  public struct MoleculeOAuthDivider: View {
    @Environment(\.moleculeTheme) private var theme
    private let label: String
    public init(_ label: String? = nil) {
      self.label = label ?? t("oauthButtons.divider", defaultValue: "or")
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        Rectangle().fill(theme.color("border")).frame(
          height: theme.spacingScale["xs"] ?? theme.spacing)
        Text(label).font(theme.captionFont)
        Rectangle().fill(theme.color("border")).frame(
          height: theme.spacingScale["xs"] ?? theme.spacing)
      }
    }
  }

  public struct MoleculeAuthModal<Challenge: View, Social: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @Binding private var sheet: LoginSheet
    @State private var draft: AccountForm
    @State private var attempted = false
    @State private var failure: String?
    private let model: any AuthProvider
    private let challenge: Challenge
    private let social: Social
    private let before: () -> Void
    private let authenticated: @MainActor (User) async -> Void
    public init(
      _ sheet: Binding<LoginSheet>, model: any AuthProvider,
      @ViewBuilder challenge: () -> Challenge = { EmptyView() },
      @ViewBuilder social: () -> Social = { EmptyView() },
      onBeforeAuth: @escaping () -> Void = {},
      onAuthenticated: @escaping @MainActor (User) async -> Void
    ) {
      _sheet = sheet
      _draft = State(
        initialValue: AccountForm(sheet.wrappedValue.mode == .signup ? .signup : .login))
      self.model = model
      self.challenge = challenge()
      self.social = social()
      before = onBeforeAuth
      authenticated = onAuthenticated
    }
    private func submit() {
      attempted = true
      failure = nil
      guard sheet.canSubmit, draft.begin() else { return }
      before()
      Task { @MainActor in
        do {
          guard case .authenticated(let member) = try await draft.perform(using: model) else {
            throw AuthError.invalidResponse
          }
          await authenticated(member)
          draft.finish(success: true)
          dismiss()
        } catch AuthError.twoFactorRequired { draft.finish(success: false, challenge: true) } catch
        {
          draft.finish(success: false)
          failure = t("auth.error.loginFailed", defaultValue: "Unable to sign in.")
        }
      }
    }
    public var body: some View {
      let login = t("auth.login.signInButton", defaultValue: "Sign in")
      let signup = t("auth.signup.createAccount", defaultValue: "Create account")
      let signingUp = sheet.mode == .signup
      MoleculeModal(signingUp ? signup : login) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          social
          MoleculeInput(
            t("auth.login.email", defaultValue: "Email"), id: "auth-modal-email",
            text: $draft.email, kind: .email, error: attempted ? draft.errors[.email] : nil)
          MoleculeInput(
            t("auth.login.password", defaultValue: "Password"), id: "auth-modal-password",
            text: $draft.password, kind: signingUp ? .newPassword : .password,
            error: attempted ? draft.errors[.password] : nil)
          if signingUp {
            MoleculeInput(
              t("auth.signup.confirmPassword", defaultValue: "Confirm password"),
              id: "auth-modal-confirm", text: $draft.confirmation, kind: .newPassword,
              error: attempted ? draft.errors[.confirmation] : nil)
            challenge
          }
          if draft.needsSecondFactor {
            MoleculeInput(
              t("settings.twoFactorCode", defaultValue: "Authentication code"),
              id: "auth-modal-code", text: $draft.twoFactor, kind: .code,
              error: attempted ? draft.errors[.twoFactor] : nil)
          }
          if let failure { Text(failure).foregroundStyle(theme.color("error")) }
          MoleculeButton(
            signingUp ? signup : login, id: "auth-modal-submit", busy: draft.submitting,
            action: submit
          ).disabled(!sheet.canSubmit)
          Button(signingUp ? login : signup) { sheet.switchMode() }
        }
        .disabled(draft.submitting)
        .onChange(of: sheet.mode) {
          let email = draft.email
          draft = AccountForm(sheet.mode == .signup ? .signup : .login)
          draft.email = email
          failure = nil
          attempted = false
        }
      }
    }
  }
#endif

#if canImport(SwiftUI)
  public struct MoleculeOnboardingModal<Media: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @Binding private var flow: OnboardingFlow
    private let media: (OnboardingFlow.Step) -> Media
    private let completed: () -> Void
    public init(
      _ flow: Binding<OnboardingFlow>,
      @ViewBuilder media: @escaping (OnboardingFlow.Step) -> Media = { _ in EmptyView() },
      onComplete: @escaping () -> Void = {}
    ) {
      _flow = flow
      self.media = media
      completed = onComplete
    }
    public var body: some View {
      if let current = flow.current {
        MoleculeModal(current.title) {
          VStack(spacing: theme.spacing) {
            media(current)
            Text(current.body)
            ProgressView(value: Double(flow.index + 1), total: Double(flow.steps.count))
              .accessibilityLabel(current.title)
            HStack(spacing: theme.spacing) {
              if flow.canSkip {
                Button(t("onboarding.skip", defaultValue: "Skip")) {
                  flow.skip()
                  dismiss()
                }
              }
              if flow.index > 0 {
                Button(t("onboarding.back", defaultValue: "Back")) { flow.previous() }
              }
              Button(
                flow.last
                  ? t("onboarding.finish", defaultValue: "Finish")
                  : t("onboarding.next", defaultValue: "Next")
              ) {
                if flow.next() {
                  completed()
                  dismiss()
                }
              }
            }
          }
        }
      }
    }
  }

  public struct MoleculeNotificationCenter: View {
    @Environment(\.moleculeTheme) private var theme
    private let panel: NotificationPanel
    private let title, empty: String?
    private let markAll, viewAll, retry: (() -> Void)?
    private let select: ((String) -> Void)?
    public init(
      _ panel: NotificationPanel, title: String? = nil, empty: String? = nil,
      markAll: (() -> Void)? = nil, viewAll: (() -> Void)? = nil, retry: (() -> Void)? = nil,
      select: ((String) -> Void)? = nil
    ) {
      self.panel = panel
      self.title = title
      self.empty = empty
      self.markAll = markAll
      self.viewAll = viewAll
      self.retry = retry
      self.select = select
    }
    private func row(_ item: NotificationStream.Item) -> some View {
      HStack(spacing: theme.spacing) {
        Image(systemName: item.icon).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: theme.spacing) {
          if item.unread {
            Text(t("notifications.unread", defaultValue: "Unread")).foregroundStyle(
              theme.color("primary"))
          }
          Text(item.title).font(item.unread ? theme.headingFont : theme.bodyFont)
          if !item.body.isEmpty { Text(item.body) }
          if !item.createdAt.isEmpty { Text(item.createdAt).font(theme.captionFont) }
        }
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(title ?? t("notifications.title", defaultValue: "Notifications")).font(
          theme.headingFont)
        if let markAll, !panel.items.isEmpty {
          Button(t("notifications.markAllRead", defaultValue: "Mark all as read"), action: markAll)
        }
        if let error = panel.error {
          Text(error).foregroundStyle(theme.color("error"))
          if let retry { Button(t("notifications.retry", defaultValue: "Retry"), action: retry) }
        }
        if panel.items.isEmpty {
          Text(empty ?? t("notifications.empty", defaultValue: "No notifications"))
        }
        ForEach(panel.items) { item in
          if let select {
            Button {
              select(item.id)
            } label: {
              row(item)
            }
          } else if let url = item.destination {
            Link(destination: url) { row(item) }
          } else {
            row(item)
          }
        }
        if let viewAll {
          Button(t("notifications.viewAll", defaultValue: "View all"), action: viewAll)
        }
      }
    }
  }

  public struct MoleculeNotificationsPage: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var pager: NotificationPager
    @State private var markError: String?
    @State private var marking = false
    private let client: NotificationPager.Client
    public init(client: NotificationPager.Client, pageSize: Int = 20, icons: [String: String] = [:])
    {
      self.client = client
      _pager = State(initialValue: NotificationPager(pageSize: pageSize, icons: icons))
    }
    private func markRead() {
      guard !marking else { return }
      marking = true
      markError = nil
      Task { @MainActor in
        do { try await client.markAllRead() } catch { markError = error.localizedDescription }
        marking = false
        pager.reload()
      }
    }
    public var body: some View {
      let query = pager.query
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(t("notificationsPage.title", defaultValue: "Notifications")).font(theme.headingFont)
        Picker(
          t("notificationsPage.filterAriaLabel", defaultValue: "Filter notifications"),
          selection: Binding(get: { pager.query.filter }, set: { pager.select($0) })
        ) {
          Text(t("notificationsPage.filterAll", defaultValue: "All")).tag(
            NotificationPager.Filter.all)
          Text(t("notificationsPage.filterUnread", defaultValue: "Unread")).tag(
            NotificationPager.Filter.unread)
          Text(t("notificationsPage.filterMentions", defaultValue: "Mentions")).tag(
            NotificationPager.Filter.mentions)
        }
        if let markError { Text(markError).foregroundStyle(theme.color("error")) }
        if pager.loading {
          ProgressView()
        } else if let error = pager.panel.error {
          Text(error)
          Button(t("notifications.retry", defaultValue: "Retry")) { pager.reload() }
        } else {
          if pager.panel.unread > 0 {
            Button(
              t(
                "notificationsPage.markAllRead", values: ["count": String(pager.panel.unread)],
                defaultValue: "Mark {{count}} as read"), action: markRead
            ).disabled(marking)
          }
          if pager.panel.items.isEmpty {
            Text(t("notifications.empty", defaultValue: "No notifications"))
          } else {
            ScrollView { MoleculeNotificationFeed(NotificationStream(pager.panel.items)) }
          }
          HStack(spacing: theme.spacing) {
            Button(t("notificationsPage.previous", defaultValue: "Previous")) { pager.previous() }
              .disabled(pager.page == 1)
            Text(
              t(
                "notificationsPage.page",
                values: ["page": String(pager.page), "total": String(pager.pageCount)],
                defaultValue: "{{page}} / {{total}}"))
            Button(t("notificationsPage.next", defaultValue: "Next")) { pager.next() }.disabled(
              !pager.hasNext)
          }
        }
      }
      .accessibilityIdentifier("notifications-page")
      .task(id: query) {
        do {
          let response = try await client.fetch(query)
          if !Task.isCancelled { pager.receive(response, for: query) }
        } catch {
          if !Task.isCancelled { pager.fail(error, for: query) }
        }
      }
    }
  }

  /// Explicit throwing content builder. Errors are caught before SwiftUI evaluates the child body.
  public struct MoleculeRootErrorBoundary<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let recovery: RootRecovery
    private let logger: any Logging
    private let build: @MainActor () throws -> Content
    public init(
      context: String, logger: any Logging, content: @escaping @MainActor () throws -> Content
    ) {
      recovery = RootRecovery(context: context)
      self.logger = logger
      build = content
    }
    public var body: some View {
      switch Result(catching: build) {
      case .success(let content): content
      case .failure(let error):
        Text(recovery.message)
          .padding(theme.spacing)
          .accessibilityAddTraits(.isStaticText)
          .task { await recovery.report(error, to: logger) }
      }
    }
  }

  public struct MoleculeFeatureFlagRow: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var feature: ManagedFeature
    private let onToggle: (String, String, Bool) -> Void
    public init(
      _ feature: Binding<ManagedFeature>, onToggle: @escaping (String, String, Bool) -> Void
    ) {
      _feature = feature
      self.onToggle = onToggle
    }
    private func binding(_ id: String) -> Binding<Bool> {
      Binding(
        get: { feature.environments.first { $0.id == id }?.enabled ?? false },
        set: { value in
          if feature.set(id, enabled: value) { onToggle(feature.key, id, value) }
        })
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(feature.name).font(theme.headingFont)
        Text(
          t("flagType." + feature.kind.rawValue, defaultValue: feature.kind.rawValue.capitalized))
        Text(feature.key).font(theme.codeFont)
        if let description = feature.description { Text(description) }
        ForEach(feature.environments) { env in
          HStack(spacing: theme.spacing) {
            Toggle(env.label, isOn: binding(env.id))
              .accessibilityLabel(
                t(
                  "featureFlagRow.aria.flagInEnvironment",
                  values: ["flag": feature.key, "environment": env.id],
                  defaultValue: "{{flag}} in {{environment}}"))
            if let percent = feature.percentage(env) {
              Text((Double(percent) / 100).formatted(.percent))
            }
          }
        }
      }
    }
  }
#endif

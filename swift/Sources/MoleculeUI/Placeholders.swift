import Foundation
import MoleculeCore

public struct SkeletonLayout: Sendable {
  public enum Animation: Sendable { case none, pulse, wave }
  public enum Length: Sendable {
    case points(Double)
    case fraction(Double)
    public func resolve(in width: Double) -> Double {
      let length =
        switch self {
        case .points(let value): value
        case .fraction(let value): value * width
        }
      return length.isFinite ? max(0, length) : 0
    }
  }
  public let widths: [Length]
  public init(lines: Int = 3) {
    widths = (0..<max(0, lines)).map { i in .fraction(i == lines - 1 ? 0.6 : 1) }
  }
  public static func circle(in theme: MoleculeTheme, size: Double? = nil) -> Double {
    if let size, size.isFinite { return max(0, size) }
    return (theme.spacingScale["xl"] ?? theme.spacing) + theme.spacing
  }
  public static func opacity(
    _ animation: Animation, time: Double, position: Double = 0, reduceMotion: Bool = false
  ) -> Double {
    guard !reduceMotion, animation != .none, time.isFinite, position.isFinite else { return 1 }
    let phase =
      time.truncatingRemainder(dividingBy: 2) - (animation == .wave ? min(1, max(0, position)) : 0)
    return 0.75 + 0.25 * cos(phase * Double.pi)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeSkeletonText: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let layout: SkeletonLayout
    private let animation: SkeletonLayout.Animation
    public init(lines: Int = 3, animation: SkeletonLayout.Animation = .pulse) {
      layout = SkeletonLayout(lines: lines)
      self.animation = animation
    }
    public var body: some View {
      TimelineView(.animation(paused: reduceMotion || animation == .none)) { context in
        VStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(layout.widths.indices, id: \.self) { i in
            GeometryReader { proxy in
              RoundedRectangle(cornerRadius: theme.radius)
                .fill(theme.color("backgroundTertiary"))
                .frame(width: layout.widths[i].resolve(in: proxy.size.width))
                .opacity(
                  SkeletonLayout.opacity(
                    animation, time: context.date.timeIntervalSinceReferenceDate,
                    position: Double(i) / Double(max(1, layout.widths.count)),
                    reduceMotion: reduceMotion))
            }.frame(height: theme.spacingScale["md"] ?? theme.spacing)
          }
        }
      }.accessibilityHidden(true)
    }
  }
  public struct MoleculeSkeletonCircle: View {
    @Environment(\.moleculeTheme) private var theme
    private let size: Double?
    private let animate: Bool
    public init(size: Double? = nil, animate: Bool = true) {
      self.size = size
      self.animate = animate
    }
    public var body: some View {
      let side = SkeletonLayout.circle(in: theme, size: size)
      MoleculeSkeleton(width: side, height: side, animate: animate).clipShape(Circle())
    }
  }
#endif

import Foundation
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class VectorElementTests: XCTestCase {
  private func specimen() throws -> SVGGraphic {
    try SVGGraphic(
      markup: """
        <svg id="chart" viewBox="0 0 100 50">
          <title>Volumes</title>
          <desc id="details">Daily traffic</desc>
          <defs>
            <linearGradient id="warm" x1="25%" x2="100%" y2="50%">
              <stop offset="0%" stop-color="primary"/>
              <stop offset="65%" stop-color="secondary" stop-opacity=".6"/>
              <stop offset=".25" stop-color="info"/>
              <stop offset="130%" stop-color="success"/>
            </linearGradient>
            <clipPath id="window"><rect width="30%" height="60%"/></clipPath>
            <pattern id="dots" width="25%" height="50%">
              <circle cx="4" cy="3" r="2" fill="text"/>
            </pattern>
          </defs>
          <rect id="base" width="100%" height="100%" fill="url(#dots)"/>
          <g id="series" fill="url(#warm)" transform="translate(10 5)" clip-path="url(#window)" opacity=".8">
            <rect id="bar" width="60%" height="40" rx="3" opacity=".5" stroke="info"
              stroke-width="1.5" stroke-dasharray="3,2,1" stroke-dashoffset="2" style="fill-opacity: 0.75">
              <title>Tuesday</title><desc>150 views</desc>
            </rect>
          </g>
          <ellipse id="overlay" cx="25" cy="20" rx="10" ry="5" pointer-events="none"/>
        </svg>
        """)
  }
  func testSVGCompositionAndEvents() throws {
    let graphic = try specimen()
    XCTAssertEqual(graphic.title, "Volumes")
    XCTAssertEqual(graphic.description, "Daily traffic")
    XCTAssertEqual(graphic.layers.count, 3)
    let bar = graphic.layers[1]
    XCTAssertEqual(bar.fill, "url(#warm)")
    XCTAssertEqual(bar.opacity, 0.4)
    XCTAssertEqual(bar.fillOpacity, 0.75)
    XCTAssertEqual(bar.dash, [3, 2, 1, 3, 2, 1])
    XCTAssertEqual(bar.dashOffset, 2)
    XCTAssertEqual(bar.strokeWidth, 1.5)
    XCTAssertEqual(bar.element.title, "Tuesday")
    XCTAssertEqual(bar.element.description, "150 views")
    XCTAssertEqual(bar.ancestry, ["series", "chart"])
    let size = CGSize(width: 200, height: 200)
    let top = graphic.hit(at: .init(x: 50, y: 90), in: size)
    XCTAssertEqual(top?.id, "bar")
    XCTAssertEqual(graphic.hit(at: .init(x: 96, y: 90), in: size)?.id, "base")
    XCTAssertNil(graphic.hit(at: .init(x: 50, y: 30), in: size))
    var calls = [String]()
    graphic.dispatch(.press(position: nil, count: 1), layer: top) { event in
      calls.append(event.currentTarget.id)
      if event.currentTarget.id == "series" { event.stopPropagation() }
    }
    XCTAssertEqual(calls, ["bar", "series"])
    let gradient = try XCTUnwrap(graphic.gradients["warm"])
    XCTAssertEqual(gradient.stops.map(\.offset), [0, 0.65, 0.65, 1])
    XCTAssertEqual(gradient.stops[1].opacity, 0.6)
    let bounds = CGRect(x: 5, y: 2, width: 80, height: 20)
    let endpoints = gradient.endpoints(in: bounds)
    XCTAssertEqual(endpoints.0, .init(x: 25, y: 2))
    XCTAssertEqual(endpoints.1, .init(x: 85, y: 12))
    let pattern = try XCTUnwrap(graphic.patterns["dots"])
    XCTAssertEqual(pattern.frame(in: bounds), .init(x: 5, y: 2, width: 20, height: 10))
    XCTAssertEqual(pattern.layers.count, 1)
  }

  func testSVGNativeTreeAndHitRules() throws {
    let graphic = try SVGGraphic(
      .init(
        .svg, ["viewBox": "0 0 100 100", "preserveAspectRatio": "none"],
        children: [
          .init(.polygon, ["id": "tri", "points": "0,0 30,0 30,30"]),
          .init(
            .polyline,
            [
              "id": "trace", "points": "40,40 70,40 70,70", "fill": "none", "stroke": "primary",
              "stroke-width": "4",
            ]),
          .init(
            .line,
            [
              "id": "axis", "x1": "10", "x2": "95", "y1": "90", "y2": "90", "stroke": "text",
              "stroke-width": "2",
            ]),
          .init(
            .image,
            [
              "id": "photo", "href": "avatar.png", "x": "70%", "y": "5", "width": "20%",
              "height": "25%",
            ]),
          .init(.text, ["x": "60", "y": "10", "text-anchor": "middle"], text: "Caption"),
        ]))
    let size = CGSize(width: 200, height: 100)
    XCTAssertEqual(graphic.hit(at: .init(x: 40, y: 5), in: size)?.id, "tri")
    XCTAssertEqual(graphic.hit(at: .init(x: 112, y: 41), in: size)?.id, "trace")
    XCTAssertNil(graphic.hit(at: .init(x: 112, y: 45), in: size))
    XCTAssertEqual(graphic.hit(at: .init(x: 80, y: 90), in: size)?.id, "axis")
    XCTAssertEqual(graphic.hit(at: .init(x: 159, y: 25), in: size)?.id, "photo")
    guard case .text(let label, let origin) = graphic.layers[4].content else {
      return XCTFail("Missing text layer")
    }
    XCTAssertEqual(label, "Caption")
    XCTAssertEqual(origin, .init(x: 60, y: 10))
    let ring = "M0 0H30V30H0Z M10 10H20V20H10Z"
    let center = CGPoint(x: 15, y: 15)
    XCTAssertFalse(try SVGPath(ring, evenOdd: true).contains(center))
    XCTAssertTrue(try SVGPath(ring).contains(center))
    XCTAssertTrue(try SVGPath("M0 0Q15 30 30 0Z").contains(.init(x: 15, y: 10)))
    let ellipse = try SVGGraphic(
      markup: "<ellipse id='e' cx='10' cy='10' rx='8' ry='5'/>", viewBox: "0 0 20 20")
    XCTAssertEqual(
      ellipse.hit(at: .init(x: 50, y: 50), in: .init(width: 100, height: 100))?.id, "e")
  }

  func testSVGTransformsAndRejectedMarkup() throws {
    let sized = try SVGGraphic(markup: "<svg width='50%' height='60' viewBox='0 0 10 10'/>")
    XCTAssertEqual(
      sized.renderedSize(in: .init(width: 240, height: 100)), .init(width: 120, height: 60))
    let matrix = try SVGTransform("translate(20,30) rotate(90) scale(2)")
    let mapped = matrix.apply(.init(x: 4, y: 3))
    XCTAssertEqual(mapped.x, 14, accuracy: 0.00001)
    XCTAssertEqual(mapped.y, 38, accuracy: 0.00001)
    let original = try XCTUnwrap(matrix.inverse(mapped))
    XCTAssertEqual(original.x, 4, accuracy: 0.00001)
    XCTAssertEqual(original.y, 3, accuracy: 0.00001)
    let slice = SVGTransform.viewport(
      .init(x: 10, y: 20, width: 20, height: 10), in: .init(x: 0, y: 0, width: 40, height: 40),
      aspect: "xMaxYMin slice")
    XCTAssertEqual(slice.apply(.init(x: 30, y: 20)), .init(x: 40, y: 0))
    XCTAssertNil(try SVGTransform("scale(0)").inverse(.zero))
    XCTAssertThrowsError(try SVGTransform("translate(a)"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<script>alert(1)</script>"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<!DOCTYPE svg><svg/>"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<rect onclick='run()'/>"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<g id='a'/><g id='a'/>"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<g clip-path='url(#missing)'/>"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<svg viewBox='0 0 -3 1'/>"))
    XCTAssertThrowsError(try SVGGraphic(markup: "<polygon points='0,1 2'/>"))
    XCTAssertThrowsError(
      try SVGGraphic(
        markup:
          "<pattern id='p' width='1' height='1'><rect width='2' height='2' fill='url(#p)'/></pattern>"
      ))
  }

  #if canImport(SwiftUI)
    @MainActor func testNativeSVGCanvas() async throws {
      let drawing = try specimen()
      let view = MoleculeSVG(drawing, listener: { _ in }, onHover: { _ in }, onGesture: { _, _ in })
      _ = view.body
      let renderer = ImageRenderer(content: MoleculeSVG(drawing).frame(width: 200, height: 100))
      renderer.scale = 1
      let image = try XCTUnwrap(renderer.cgImage)
      XCTAssertEqual(image.width, 200)
      XCTAssertEqual(image.height, 100)
    }
  #endif
}

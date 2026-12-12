import Foundation
import MoleculeCore

#if canImport(WebKit)
  import WebKit
#endif

/// Bind an app-owned document which loads local Chart.js 4.6.1 and Leaflet 1.9.4 bundles.
/// Only serialized arguments cross the bridge. Callback and plugin names resolve to entries
/// preinstalled by the app in the document's moleculeChartCallbacks and moleculeChartPlugins maps.
public struct VisualBrowser: Sendable {
  public enum Failure: Error { case invalidOrigin, closed, invalidResponse }
  private let evaluate: @Sendable (Data) async throws -> String
  private let origin: String
  private static func check(_ url: URL) throws -> String {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
      !host.isEmpty, url.user == nil, url.password == nil,
      scheme == "https" || (scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host))
    else { throw Failure.invalidOrigin }
    let port =
      url.port.flatMap { value in value == (scheme == "https" ? 443 : 80) ? nil : ":\(value)" }
      ?? ""
    return scheme + "://" + host + port
  }
  public init(page: E2EPage, origin: URL) throws {
    self.origin = try Self.check(origin)
    evaluate = { payload in try await page.evaluate(Self.script, as: String.self, argument: payload)
    }
  }
  #if canImport(WebKit)
    @MainActor public init(webView: WKWebView, origin: URL) throws {
      self.origin = try Self.check(origin)
      evaluate = { @MainActor [weak webView] payload in
        guard let webView else { throw Failure.closed }
        let argument = try JSONSerialization.jsonObject(with: payload)
        return try await withCheckedThrowingContinuation { continuation in
          webView.callAsyncJavaScript(
            "return await (" + Self.script + ")(payload)", arguments: ["payload": argument],
            in: nil, in: .page
          ) { result in
            do {
              guard let text = try result.get() as? String else { throw Failure.invalidResponse }
              continuation.resume(returning: text)
            } catch { continuation.resume(throwing: error) }
          }
        }
      }
    }
  #endif
  fileprivate func call<T: Decodable & Sendable>(
    _ endpoint: Endpoint, _ action: String, _ value: SocketValue, as type: T.Type
  ) async throws -> T {
    let packet: SocketValue = .object([
      "origin": .string(origin), "engine": .string(endpoint.engine), "id": .string(endpoint.id),
      "container": .string(endpoint.container), "action": .string(action), "arg": value,
    ])
    let output = try await evaluate(JSONEncoder().encode(packet))
    return try JSONDecoder().decode(type, from: Data(output.utf8))
  }
  fileprivate struct Endpoint: Sendable {
    let engine, container: String
    let id = UUID().uuidString
    let browser: VisualBrowser
    func call<T: Decodable & Sendable>(
      _ action: String, _ value: SocketValue = .null, as type: T.Type
    ) async throws -> T {
      try await browser.call(self, action, value, as: type)
    }
    func perform(_ action: String, _ value: SocketValue = .null) async throws {
      _ = try await call(action, value, as: Bool.self)
    }
    func stream(interval: Duration) -> AsyncThrowingStream<VisualEvent, Error> {
      AsyncThrowingStream { sink in
        let task = Task {
          do {
            while !Task.isCancelled {
              guard let events = try await call("poll", as: [VisualEvent]?.self) else { break }
              for event in events { sink.yield(event) }
              try await Task.sleep(for: max(.milliseconds(10), interval))
            }
            sink.finish()
          } catch is CancellationError { sink.finish() } catch { sink.finish(throwing: error) }
        }
        sink.onTermination = { _ in task.cancel() }
      }
    }
  }
  private static let script = #"""
    async p => {
      if (location.origin !== p.origin || window !== window.top) throw Error('Visualization origin mismatch');
      const stores = window[Symbol.for('molecule.visuals')] ??= new Map();
      const {id, action, arg} = p;
      const entry = stores.get(id);
      const result = value => JSON.stringify(value ?? null);
      const element = () => {
        const node = document.getElementById(p.container);
        if (!node) throw Error('Missing visualization container');
        return node;
      };
      if (action === 'destroy') {
        if (entry) {
          entry.destroy();
          stores.delete(id);
        }
        return result(true);
      }
      if (action === 'events') return result(entry?.events.splice(0) ?? []);
      if (action === 'poll') return result(entry?.events.splice(0));
      const events = entry?.events ?? [];
      const emit = event => {
        if (events.length === 1024) events.shift();
        events.push(event);
      };
      if (p.engine === 'chartjs') {
        const Chart = window.Chart;
        if (!Chart || Chart.version !== '4.6.1') throw Error('Load the local Chart.js 4.6.1 UMD bundle');
        const types = new Map(Object.entries({
          line:'line', bar:'bar', pie:'pie', doughnut:'doughnut', area:'line',
          scatter:'scatter', bubble:'bubble', radar:'radar', polar:'polarArea'
        }));
        if (action === 'types') return result([...types.keys()]);
        if (action === 'register') {
          const plugin = window.moleculeChartPlugins?.get(arg);
          if (!plugin) throw Error('Register a trusted Chart.js plugin in moleculeChartPlugins');
          Chart.register(plugin);
          return result(true);
        }
        if (action === 'defaults') {
          for (const key of ['responsive','maintainAspectRatio']) {
            if (typeof arg[key] === 'boolean') {
              Chart.defaults[key] = arg[key];
              if (key === 'maintainAspectRatio') stores.set('aspectDefault',arg[key]);
            }
          }
          return result(true);
        }
        const functions = value => {
          if (!value || typeof value !== 'object') return value;
          if (Array.isArray(value)) return value.map(functions);
          if (typeof value.$callback === 'string') {
            const callback = window.moleculeChartCallbacks?.get(value.$callback);
            if (typeof callback !== 'function') throw Error('Missing trusted chart callback');
            return callback;
          }
          return Object.fromEntries(Object.entries(value).filter(([k]) =>
            !['__proto__','prototype','constructor'].includes(k)
          ).map(([k,v])=>[k,functions(v)]));
        };
        const handler = (name, callback) => (event, elements, chart) => {
          emit({name,x:event.x,y:event.y,elements:elements.map(({datasetIndex,index})=>({datasetIndex,index}))});
          callback?.(event,elements,chart);
        };
        const options = cfg => {
          const scales = {...(cfg.xAxis ? {x:cfg.xAxis}:{}), ...(cfg.yAxis ? {y:cfg.yAxis}:{}), ...cfg.axes};
          const value = {
            responsive:cfg.responsive ?? Chart.defaults.responsive,
            maintainAspectRatio:cfg.maintainAspectRatio ?? stores.get('aspectDefault') ?? false,
            onClick:handler('click',cfg.onClick),onHover:handler('hover',cfg.onHover),
            plugins:{title:cfg.title,legend:cfg.legend,tooltip:cfg.tooltip}
          };
          if (cfg.aspectRatio != null) value.aspectRatio = cfg.aspectRatio;
          if (cfg.padding != null) value.layout = {padding:cfg.padding};
          if (cfg.animation != null) {
            const {disabled,...animation} = cfg.animation;
            value.animation = disabled ? false:animation;
          }
          if (Object.keys(scales).length) value.scales = scales;
          return value;
        };
        const dataset = (style,data) => {
          const next = {...data,data:data.data.map(point=>typeof point === 'number'?point:{...point})};
          if (style === 'area' && next.fill == null) next.fill = true;
          return next;
        };
        if (action === 'create') {
          const cfg = functions(arg);
          const type = types.get(cfg.type);
          if (!type) throw Error('Unsupported Chart.js chart type '+cfg.type+'. Supported: '+[...types.keys()].join(', '));
          const node = element();
          const canvas = node instanceof HTMLCanvasElement ? node : (node.querySelector('canvas') ?? node.appendChild(document.createElement('canvas')));
          if (entry || Chart.getChart(canvas)) throw Error('Canvas already bound');
          const chart = new Chart(canvas,{type,data:{labels:cfg.labels,datasets:cfg.datasets.map(d=>dataset(cfg.type,d))},options:options(cfg)});
          stores.set(id,{chart,cfg,events,destroy:()=>chart.destroy()});
          return result(true);
        }
        if (!entry?.chart) throw Error('Chart not mounted');
        const chart = entry.chart;
        const series = chart.data.datasets;
        if (action === 'image') return result(chart.toBase64Image(arg.type,arg.quality));
        if (action === 'state') {
          return result({
            type:chart.config.type,labels:chart.data.labels,datasets:series,
            width:chart.width,height:chart.height,visible:series.flatMap((_,i)=>chart.isDatasetVisible(i)?[i]:[]),
            responsive:chart.options.responsive,maintainAspectRatio:chart.options.maintainAspectRatio,
            aspectRatio:chart.aspectRatio,title:chart.options.plugins.title?.text,
            scales:Object.keys(chart.scales),animation:chart.options.animation!==false
          });
        }
        if (action === 'resize') { chart.resize(arg.width,arg.height); return result(true); }
        if (action === 'show' || action === 'hide' || action === 'toggle') {
          if (series[arg]) {
            const show = action === 'show' || (action === 'toggle' && !chart.isDatasetVisible(arg));
            if (show) chart.show(arg); else chart.hide(arg);
          }
          return result(true);
        }
        switch (action) {
        case 'update': {
          const change = functions(arg);
          const cfg = {...entry.cfg,...change};
          if (change.type && change.type !== entry.cfg.type) throw Error('Remount to change chart type');
          if (change.labels !== undefined) chart.data.labels = change.labels;
          if (change.datasets !== undefined) chart.data.datasets = change.datasets.map(d=>dataset(cfg.type,d));
          chart.options = options(cfg);
          entry.cfg = cfg;
          break;
        }
        case 'setData': if (series[arg.index]) series[arg.index].data = arg.data; break;
        case 'addDataset': series.push(dataset(entry.cfg.type,functions(arg))); break;
        case 'removeDataset': series.splice(arg,1); break;
        case 'addData':
          chart.data.labels?.push(arg.label);
          series.forEach((s,i)=>s.data.push(arg.values[i] ?? 0));
          break;
        case 'removeData':
          for (const array of [chart.data.labels,...series.map(s=>s.data)]) {
            if (array) arg == null ? array.pop():array.splice(arg,1);
          }
          break;
        default: throw Error('Unknown chart operation');
        }
        chart.update();
        return result(true);
      }
      const L = window.L;
      if (!L || L.version !== '1.9.4') throw Error('Load local Leaflet 1.9.4 JS and CSS');
      const osm = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
      const point = c => [c.lat,c.lng];
      const coordinate = ({lat,lng})=>({lat,lng});
      const text = value => {
        const node = document.createElement('span');
        node.textContent = value;
        return node;
      };
      if (action === 'styles') return result([{id:'osm',name:'OpenStreetMap',url:osm}]);
      if (action === 'create') {
        if (entry) throw Error('Map already bound');
        const config = {
          center:arg.center ? point(arg.center):[0,0], zoom:arg.zoom ?? 2,
          scrollWheelZoom:arg.scrollZoom ?? true, doubleClickZoom:arg.doubleClickZoom ?? true,
          touchZoom:arg.touchZoomRotate ?? true, dragging:arg.dragPan ?? true, keyboard:arg.keyboard ?? true
        };
        for (const key of ['minZoom','maxZoom','zoomAnimation','fadeAnimation','markerZoomAnimation']) {
          if (arg[key] !== undefined) config[key] = arg[key];
        }
        const map = L.map(element(),config);
        try {
          const path = arg.tileURL ?? osm;
          if (path !== osm && new URL(path,location.href).origin !== location.origin) throw Error('Use OSM or a local tile endpoint');
          const layer = L.tileLayer(path,{attribution:'&copy; OpenStreetMap contributors',maxZoom:19}).addTo(map);
          if (arg.maxBounds) map.setMaxBounds([point(arg.maxBounds.sw),point(arg.maxBounds.ne)]);
          stores.set(id,{map,events,layer,markers:new Map(),shapes:new Map(),handlers:new Map(),destroy:()=>map.remove()});
        } catch (error) { map.remove();throw error; }
        return result(true);
      }
      if (!entry?.map) throw Error('Map not mounted');
      const {map,markers,shapes,handlers} = entry;
      const viewport = () => ({center:coordinate(map.getCenter()),zoom:map.getZoom()});
      const removeMarker = id => {
        markers.get(id)?.marker.remove();
        markers.delete(id);
        for (const [key,subscription] of handlers) if (subscription.marker===id) {
          subscription.off();
          handlers.delete(key);
        }
      };
      const makeMarker = cfg => {
        const options = {iconSize:cfg.iconSize ?? [26,38], iconAnchor:cfg.iconAnchor ?? [13,38]};
        let icon;
        if (cfg.icon) {
          const url = new URL(cfg.icon,location.href);
          if (!['https:','http:'].includes(url.protocol)) throw Error('Unsupported marker icon URL');
          icon = L.icon({...options,iconUrl:url.href});
        } else {
          const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
          svg.setAttribute('viewBox','0 0 26 38');
          svg.setAttribute('width','26');
          svg.setAttribute('height','38');
          const path = document.createElementNS(svg.namespaceURI,'path');
          path.setAttribute('d','M13 0C5.8 0 0 5.8 0 13c0 9.2 13 25 13 25s13-15.8 13-25C26 5.8 20.2 0 13 0z');
          path.setAttribute('fill',CSS.supports('color',cfg.color)?cfg.color:'#2563eb');
          const circle = document.createElementNS(svg.namespaceURI,'circle');
          circle.setAttribute('cx','13');circle.setAttribute('cy','13');
          circle.setAttribute('r','5');circle.setAttribute('fill','#fff');
          svg.append(path,circle);
          icon = L.divIcon({className:'',html:svg,iconSize:[26,38],iconAnchor:[13,38],popupAnchor:[0,-34]});
        }
        const marker = L.marker(point(cfg.position),{icon,title:cfg.title,draggable:cfg.draggable ?? false,opacity:cfg.opacity ?? 1});
        if (cfg.popup) marker.bindPopup(text(cfg.popup));
        marker.on('dragend',()=>{cfg.position=coordinate(marker.getLatLng())});
        removeMarker(cfg.id);
        markers.set(cfg.id,{marker:marker.addTo(map),config:cfg});
      };
      switch (action) {
      case 'state': {
        const bounds = map.getBounds();
        return result({
          ...viewport(),bounds:{sw:coordinate(bounds.getSouthWest()),ne:coordinate(bounds.getNorthEast())},
          markers:[...markers.values()].map(item=>item.config),shapes:[...shapes.keys()],
          tile:entry.layer._url,scrollZoom:map.scrollWheelZoom.enabled(),dragPan:map.dragging.enabled(),
          popup:map.getContainer().querySelector('.leaflet-popup-content')?.textContent ?? null
        });
      }
      case 'viewport':map.setView(arg.center?point(arg.center):map.getCenter(),arg.zoom ?? map.getZoom());break;
      case 'fly':map.flyTo(arg.center?point(arg.center):map.getCenter(),arg.zoom ?? map.getZoom(),{animate:arg.animate});break;
      case 'fit':map.fitBounds([point(arg.sw),point(arg.ne)],{padding:[arg.padding??0,arg.padding??0],animate:arg.animate});break;
      case 'marker':makeMarker(arg);break;
      case 'updateMarker':{
        const old = markers.get(arg.id);
        if (old) makeMarker({...old.config,...arg.updates,id:arg.id});
        break;
      }
      case 'removeMarker':removeMarker(arg);break;
      case 'clearMarkers':for (const key of [...markers.keys()]) removeMarker(key);break;
      case 'shape':{
        const {kind,config:c} = arg;
        const key = kind+':'+c.id;
        const opts = {color:c.strokeColor,weight:c.strokeWidth,opacity:c.strokeOpacity,dashArray:c.dashArray?.join(','),fillColor:c.fillColor,fillOpacity:c.fillOpacity};
        for (const k in opts) if (opts[k] == null) delete opts[k];
        const shape = kind==='polyline' ? L.polyline(c.path.map(point),opts)
          : kind==='polygon' ? L.polygon(c.path.map(point),opts)
          : L.circle(point(c.center),{...opts,radius:c.radius});
        shapes.get(key)?.remove();
        shapes.set(key,shape.addTo(map));
        break;
      }
      case 'removeShape':shapes.get(arg)?.remove();shapes.delete(arg);break;
      case 'popup':L.popup(arg.maxWidth?{maxWidth:arg.maxWidth}:{}).setLatLng(point(arg.position)).setContent(text(arg.content)).openOn(map);break;
      case 'closePopups':map.closePopup();break;
      case 'project':{ const {x,y}=map.latLngToContainerPoint(point(arg));return result({x,y}); }
      case 'unproject':return result(coordinate(map.containerPointToLatLng([arg.x,arg.y])));
      case 'resize':map.invalidateSize();break;
      case 'on':{
        const marker = arg.marker==null ? null:markers.get(arg.marker);
        if (arg.marker!=null && !marker) break;
        const target = marker?.marker ?? map;
        const callback = e=>emit({token:arg.token,name:arg.name,viewport:viewport(),marker:marker?.config,coordinates:e.latlng && coordinate(e.latlng),point:e.containerPoint && {x:e.containerPoint.x,y:e.containerPoint.y}});
        target.on(arg.name,callback);
        handlers.set(arg.token,{marker:arg.marker,off:()=>target.off(arg.name,callback)});
        break;
      }
      case 'off':handlers.get(arg)?.off();handlers.delete(arg);break;
      case 'snapshot':throw Error('Leaflet has no built-in export');
      default:throw Error('Unknown map operation');
      }
      return result(true);
    }
    """#
}

public struct VisualEvent: Decodable, Sendable {
  public struct Hit: Decodable, Sendable {
    public let datasetIndex, index: Int
  }
  public let name: String
  public let token: String?
  public let elements: [Hit]?
  public let x, y: Double?
  public let viewport, marker, coordinates, point: [String: SocketValue]?
}

public struct ChartJSBrowser: Sendable {
  public typealias Fields = [String: SocketValue]
  public struct State: Decodable, Sendable {
    public let type: String
    public let labels: [SocketValue]?
    public let datasets: [Fields]
    public let visible: [Int]
    public let width, height: Double
    public let scales: [String]
    public let responsive, maintainAspectRatio, animation: Bool
    public let aspectRatio: Double?
    public let title: SocketValue?
  }
  public enum ImageType: String, Sendable {
    case png = "image/png"
    case jpeg = "image/jpeg"
    case webp = "image/webp"
  }
  private let endpoint: VisualBrowser.Endpoint
  public init(_ browser: VisualBrowser, container: String) {
    endpoint = .init(engine: "chartjs", container: container, browser: browser)
  }
  public static func callback(_ name: String) -> SocketValue {
    .object(["$callback": .string(name)])
  }
  public func registerPlugin(named name: String) async throws {
    try await endpoint.perform("register", .string(name))
  }
  public func setDefaults(responsive: Bool, maintainAspectRatio: Bool) async throws {
    try await endpoint.perform(
      "defaults",
      .object(["responsive": .bool(responsive), "maintainAspectRatio": .bool(maintainAspectRatio)]))
  }
  public func supportedTypes() async throws -> [String] {
    try await endpoint.call("types", as: [String].self)
  }
  public func create(_ style: RichChart.Style, datasets: [Fields], options: Fields = [:])
    async throws
  {
    var config = options
    config["type"] = .string(style.rawValue)
    config["datasets"] = .array(datasets.map(SocketValue.object))
    try await endpoint.perform("create", .object(config))
  }
  public func update(_ options: Fields = [:]) async throws {
    try await endpoint.perform("update", .object(options))
  }
  public func resize(_ size: CGSize? = nil) async throws {
    var fields: Fields = [:]
    if let size { fields = ["width": .number(size.width), "height": .number(size.height)] }
    try await endpoint.perform("resize", .object(fields))
  }
  public func state() async throws -> State { try await endpoint.call("state", as: State.self) }
  public func setVisible(_ index: Int, visible: Bool? = nil) async throws {
    try await endpoint.perform(
      visible.map { $0 ? "show" : "hide" } ?? "toggle", .integer(Int64(index)))
  }
  public func setData(_ index: Int, _ data: [SocketValue]) async throws {
    try await endpoint.perform(
      "setData", .object(["index": .integer(Int64(index)), "data": .array(data)]))
  }
  public func addDataset(_ fields: Fields) async throws {
    try await endpoint.perform("addDataset", .object(fields))
  }
  public func removeDataset(_ index: Int) async throws {
    try await endpoint.perform("removeDataset", .integer(Int64(index)))
  }
  public func addData(_ label: SocketValue, values: [Double]) async throws {
    try await endpoint.perform(
      "addData", .object(["label": label, "values": .array(values.map(SocketValue.number))]))
  }
  public func removeData(_ index: Int? = nil) async throws {
    try await endpoint.perform("removeData", index.map { .integer(Int64($0)) } ?? .null)
  }
  public func toBase64Image(type: ImageType = .png, quality: Double = 1) async throws -> String {
    try await endpoint.call(
      "image", .object(["type": .string(type.rawValue), "quality": .number(quality)]),
      as: String.self)
  }
  public func events(interval: Duration = .milliseconds(50)) -> AsyncThrowingStream<
    VisualEvent, Error
  > { endpoint.stream(interval: interval) }
  public func drainEvents() async throws -> [VisualEvent] {
    try await endpoint.call("events", as: [VisualEvent].self)
  }
  public func destroy() async throws { try await endpoint.perform("destroy") }
}

extension MapCoordinate {
  fileprivate var browserValue: SocketValue {
    .object(["lat": .number(latitude), "lng": .number(longitude)])
  }
}

public struct LeafletBrowser: Sendable {
  public typealias Fields = [String: SocketValue]
  public enum Event: String, Sendable {
    case click, dblclick, contextmenu, mouseenter, mouseleave, mousemove, movestart, move, moveend,
      zoomstart, zoom, zoomend, load, idle, resize
  }
  public struct Point: Decodable, Sendable, Equatable { public let lat, lng: Double }
  public struct Bounds: Decodable, Sendable { public let sw, ne: Point }
  public struct State: Decodable, Sendable {
    public let center: Point
    public let bounds: Bounds
    public let zoom: Double
    public let markers: [Fields]
    public let shapes: [String]
    public let tile: String
    public let scrollZoom, dragPan: Bool
    public let popup: String?
  }
  private let endpoint: VisualBrowser.Endpoint
  public init(_ browser: VisualBrowser, container: String) {
    endpoint = .init(engine: "leaflet", container: container, browser: browser)
  }
  public func styles() async throws -> [Fields] {
    try await endpoint.call("styles", as: [Fields].self)
  }
  public func create(center: MapCoordinate? = nil, zoom: Double = 2, options: Fields = [:])
    async throws
  {
    var config = options
    if let center { config["center"] = center.browserValue }
    config["zoom"] = .number(zoom)
    try await endpoint.perform("create", .object(config))
  }
  public func state() async throws -> State { try await endpoint.call("state", as: State.self) }
  public func setViewport(
    center: MapCoordinate? = nil, zoom: Double? = nil, fly: Bool = false, animate: Bool = true
  ) async throws {
    var data: Fields = ["animate": .bool(animate)]
    if let center { data["center"] = center.browserValue }
    if let zoom { data["zoom"] = .number(zoom) }
    try await endpoint.perform(fly ? "fly" : "viewport", .object(data))
  }
  public func fit(_ bounds: MapExtent, padding: Double = 0, animate: Bool = false) async throws {
    try await endpoint.perform(
      "fit",
      .object([
        "sw": bounds.southwest.browserValue, "ne": bounds.northeast.browserValue,
        "padding": .number(padding), "animate": .bool(animate),
      ]))
  }
  public func addMarker(_ id: String, position: MapCoordinate, options: Fields = [:]) async throws {
    var data = options
    data["id"] = .string(id)
    data["position"] = position.browserValue
    try await endpoint.perform("marker", .object(data))
  }
  public func updateMarker(_ id: String, updates: Fields) async throws {
    try await endpoint.perform(
      "updateMarker", .object(["id": .string(id), "updates": .object(updates)]))
  }
  public func removeMarker(_ id: String) async throws {
    try await endpoint.perform("removeMarker", .string(id))
  }
  public func clearMarkers() async throws { try await endpoint.perform("clearMarkers") }
  public func addLayer(_ id: String, shape: LayerMap.Shape, options: Fields = [:]) async throws {
    var data = options
    data["id"] = .string(id)
    let kind: LeafletSession.LayerKind
    switch shape {
    case .polyline(let line):
      kind = .polyline
      data["path"] = .array(line.map(\.browserValue))
    case .polygon(let points):
      kind = .polygon
      data["path"] = .array(points.map(\.browserValue))
    case .circle(let center, let radius):
      kind = .circle
      data["center"] = center.browserValue
      data["radius"] = .number(radius)
    }
    try await endpoint.perform(
      "shape", .object(["kind": .string(kind.rawValue), "config": .object(data)]))
  }
  public func removeLayer(_ id: String, kind: LeafletSession.LayerKind) async throws {
    try await endpoint.perform("removeShape", .string(kind.rawValue + ":" + id))
  }
  public func openPopup(_ content: String, position: MapCoordinate, maxWidth: Double = 300)
    async throws
  {
    try await endpoint.perform(
      "popup",
      .object([
        "content": .string(content), "position": position.browserValue,
        "maxWidth": .number(maxWidth),
      ]))
  }
  public func closePopups() async throws { try await endpoint.perform("closePopups") }
  public func project(_ coordinate: MapCoordinate) async throws -> CGPoint {
    let values = try await endpoint.call(
      "project", coordinate.browserValue, as: [String: Double].self)
    guard let x = values["x"], let y = values["y"] else {
      throw VisualBrowser.Failure.invalidResponse
    }
    return CGPoint(x: x, y: y)
  }
  public func unproject(_ point: CGPoint) async throws -> MapCoordinate {
    let result = try await endpoint.call(
      "unproject", .object(["x": .number(point.x), "y": .number(point.y)]), as: Point.self)
    guard let coordinate = MapCoordinate(latitude: result.lat, longitude: result.lng) else {
      throw VisualBrowser.Failure.invalidResponse
    }
    return coordinate
  }
  public func resize() async throws { try await endpoint.perform("resize") }
  public func on(_ event: Event, marker: String? = nil) async throws -> UUID {
    let token = UUID()
    var fields: Fields = ["name": .string(event.rawValue), "token": .string(token.uuidString)]
    if let marker { fields["marker"] = .string(marker) }
    try await endpoint.perform("on", .object(fields))
    return token
  }
  public func off(_ token: UUID) async throws {
    try await endpoint.perform("off", .string(token.uuidString))
  }
  public func events(interval: Duration = .milliseconds(50)) -> AsyncThrowingStream<
    VisualEvent, Error
  > { endpoint.stream(interval: interval) }
  public func drainEvents() async throws -> [VisualEvent] {
    try await endpoint.call("events", as: [VisualEvent].self)
  }
  public func snapshot() async throws -> String {
    try await endpoint.call("snapshot", as: String.self)
  }
  public func destroy() async throws { try await endpoint.perform("destroy") }
}

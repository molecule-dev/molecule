import Foundation

/// A table whose selection is keyed by identity, independent of visual row order.
public struct TableModel<Row: Identifiable & Sendable>: Sendable where Row.ID: Sendable {
  public struct Column: Identifiable, Sendable {
    public let id: String
    public let label: String
    public let value: @Sendable (Row) -> String
    public init(id: String, label: String, value: @escaping @Sendable (Row) -> String) {
      self.id = id
      self.label = label
      self.value = value
    }
  }
  public struct Sort: Sendable {
    public let column: String
    public let ascending: Bool
    public init(_ column: String, ascending: Bool = true) {
      self.column = column
      self.ascending = ascending
    }
  }
  public var rows: [Row] {
    didSet {
      selection.formIntersection(rows.map(\.id))
      page = 0
    }
  }
  public var columns: [Column] {
    didSet {
      let ids = Set(columns.map(\.id))
      sorting.removeAll { !ids.contains($0.column) }
      filters = filters.filter { ids.contains($0.key) }
    }
  }
  public var sorting: [Sort] = [] { didSet { page = 0 } }
  public var filters: [String: String] = [:] { didSet { page = 0 } }
  public private(set) var selection: Set<Row.ID> = []
  public private(set) var page = 0
  public private(set) var pageSize: Int
  public init(rows: [Row], columns: [Column], pageSize: Int = 20) {
    self.rows = rows
    self.columns = columns
    self.pageSize = max(1, pageSize)
  }
  public var filtered: [Row] {
    let active = columns.compactMap { column -> (Column, String)? in
      guard let query = filters[column.id], !query.isEmpty else { return nil }
      return (column, query)
    }
    let order = sorting.compactMap { sort in
      columns.first { $0.id == sort.column }.map { ($0, sort.ascending) }
    }
    let result = rows.filter { row in
      active.allSatisfy { column, query in column.value(row).localizedStandardContains(query) }
    }
    guard !order.isEmpty else { return result }
    return result.sorted { lhs, rhs in
      for (column, ascending) in order {
        let comparison = column.value(lhs).localizedStandardCompare(column.value(rhs))
        if comparison != .orderedSame {
          return comparison == (ascending ? .orderedAscending : .orderedDescending)
        }
      }
      return false
    }
  }
  public var pageCount: Int {
    let n = filtered.count
    return n == 0 ? 0 : (n - 1) / pageSize + 1
  }
  public var visible: ArraySlice<Row> { filtered.dropFirst(page * pageSize).prefix(pageSize) }
  public var selected: [Row] { rows.filter { selection.contains($0.id) } }
  public mutating func paginate(to index: Int, size: Int? = nil) {
    if let size { pageSize = max(1, size) }
    page = max(0, min(index, pageCount - 1))
  }
  public mutating func select(_ id: Row.ID, selected: Bool) {
    if selected, rows.contains(where: { $0.id == id }) {
      selection.insert(id)
    } else {
      selection.remove(id)
    }
  }
  public mutating func toggle(_ id: Row.ID) { select(id, selected: !selection.contains(id)) }
  public mutating func selectAll() { selection = Set(filtered.map(\.id)) }
  public mutating func clearSelection() { selection.removeAll() }
}

public enum BoardError: Error, Equatable { case duplicateID, missing, full, invalidOrder }

/// Value semantics make a successful edit a single atomic state update for SwiftUI.
public struct KanbanBoard<Card: Identifiable & Sendable>: Sendable where Card.ID: Sendable {
  public struct Column: Identifiable, Sendable {
    public let id: String
    public var title: String
    public fileprivate(set) var cards: [Card]
    public var limit: Int?
    public init(id: String, title: String, cards: [Card] = [], limit: Int? = nil) {
      self.id = id
      self.title = title
      self.cards = cards
      self.limit = limit
    }
    public var full: Bool { limit.map { cards.count >= $0 } ?? false }
  }
  public private(set) var columns: [Column]
  public private(set) var activeCard: Card.ID?
  public private(set) var activeColumn: String?
  public init(columns: [Column] = []) throws {
    let cards = columns.flatMap(\.cards)
    guard Set(columns.map(\.id)).count == columns.count, Set(cards.map(\.id)).count == cards.count
    else { throw BoardError.duplicateID }
    guard columns.allSatisfy({ $0.cards.count <= ($0.limit ?? .max) }) else {
      throw BoardError.full
    }
    self.columns = columns
  }
  public func find(_ id: Card.ID) -> (column: Int, index: Int)? {
    for (i, column) in columns.enumerated() {
      if let index = column.cards.firstIndex(where: { $0.id == id }) { return (i, index) }
    }
    return nil
  }
  public mutating func activate(card: Card.ID?) throws {
    guard let card else {
      activeCard = nil
      activeColumn = nil
      return
    }
    guard let source = find(card) else { throw BoardError.missing }
    activeCard = card
    activeColumn = columns[source.column].id
  }
  public mutating func insert(_ card: Card, into id: String, at index: Int = .max) throws {
    guard find(card.id) == nil else { throw BoardError.duplicateID }
    guard let column = columns.firstIndex(where: { $0.id == id }) else { throw BoardError.missing }
    guard !columns[column].full else { throw BoardError.full }
    columns[column].cards.insert(card, at: max(0, min(index, columns[column].cards.count)))
  }
  public mutating func update(_ card: Card) throws {
    guard let source = find(card.id) else { throw BoardError.missing }
    columns[source.column].cards[source.index] = card
  }
  @discardableResult public mutating func remove(_ id: Card.ID) throws -> Card {
    guard let source = find(id) else { throw BoardError.missing }
    if activeCard == id { try activate(card: nil) }
    return columns[source.column].cards.remove(at: source.index)
  }
  public mutating func move(_ card: Card.ID, to id: String, at index: Int = .max) throws {
    var next = self
    let value = try next.remove(card)
    try next.insert(value, into: id, at: index)
    if activeCard == card { try next.activate(card: card) }
    self = next
  }
  public mutating func insertColumn(_ column: Column, at index: Int = .max) throws {
    var next = columns
    next.insert(column, at: max(0, min(index, next.count)))
    columns = try Self(columns: next).columns
  }
  public mutating func updateColumn(_ id: String, title: String, limit: Int?) throws {
    guard let index = columns.firstIndex(where: { $0.id == id }) else { throw BoardError.missing }
    guard columns[index].cards.count <= (limit ?? .max) else { throw BoardError.full }
    columns[index].title = title
    columns[index].limit = limit
  }
  public mutating func removeColumn(_ id: String) throws {
    guard let index = columns.firstIndex(where: { $0.id == id }) else { throw BoardError.missing }
    if activeColumn == id { try activate(card: nil) }
    columns.remove(at: index)
  }
  public mutating func reorder(_ ids: [String]) throws {
    guard ids.count == columns.count, Set(ids) == Set(columns.map(\.id)) else {
      throw BoardError.invalidOrder
    }
    let byID = Dictionary(uniqueKeysWithValues: columns.map { ($0.id, $0) })
    columns = ids.compactMap { byID[$0] }
  }
}

public struct Schedule: Sendable {
  public struct Event: Sendable, Identifiable, Equatable {
    public let id: String
    public var title: String
    public var start: Date
    public var end: Date
    public var allDay: Bool
    public init(id: String, title: String, start: Date, end: Date, allDay: Bool = false) {
      self.id = id
      self.title = title
      self.start = start
      self.end = end
      self.allDay = allDay
    }
  }
  public enum Span: Sendable { case month, week, day, agenda }
  public enum Failure: Error { case invalidInterval, duplicate, missing }
  public var date: Date
  public var calendar: Calendar
  public var span: Span
  public private(set) var events: [Event] = []
  public init(date: Date = Date(), calendar: Calendar = .current, span: Span = .month) {
    self.date = date
    self.calendar = calendar
    self.span = span
  }
  public var component: Calendar.Component {
    switch span {
    case .month: .month
    case .week, .agenda: .weekOfYear
    case .day: .day
    }
  }
  public mutating func navigate(_ steps: Int) {
    if let next = calendar.date(byAdding: component, value: steps, to: date) { date = next }
  }
  public var visible: [Event] {
    guard let interval = calendar.dateInterval(of: component, for: date) else { return [] }
    return events.filter { $0.start < interval.end && $0.end > interval.start }
      .sorted { $0.start < $1.start }
  }
  public mutating func setEvents(_ values: [Event]) throws {
    guard Set(values.map(\.id)).count == values.count else { throw Failure.duplicate }
    guard values.allSatisfy({ $0.end > $0.start }) else { throw Failure.invalidInterval }
    events = values
  }
  public mutating func add(_ event: Event) throws { try setEvents(events + [event]) }
  public mutating func update(_ event: Event) throws {
    guard let i = events.firstIndex(where: { $0.id == event.id }) else { throw Failure.missing }
    guard event.end > event.start else { throw Failure.invalidInterval }
    events[i] = event
  }
  public mutating func remove(_ id: String) { events.removeAll { $0.id == id } }
}

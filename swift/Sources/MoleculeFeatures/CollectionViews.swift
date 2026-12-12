#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeCore
  import MoleculeUI
  import Charts

  public struct MoleculeDataTable<Row: Identifiable & Sendable>: View where Row.ID: Sendable {
    @Binding private var table: TableModel<Row>
    @Environment(\.moleculeTheme) private var theme
    public init(table: Binding<TableModel<Row>>) { _table = table }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        ScrollView(.horizontal) {
          Grid(
            alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing
          ) {
            GridRow {
              Button(t("table.selectAll", defaultValue: "Select all")) { table.selectAll() }
                .accessibilityIdentifier("table.selectAll")
              ForEach(table.columns) { column in
                VStack(alignment: .leading, spacing: theme.spacing) {
                  Button(column.label) {
                    let sort = table.sorting.first
                    let ascending = sort?.column == column.id ? !(sort?.ascending ?? true) : true
                    table.sorting = [.init(column.id, ascending: ascending)]
                  }
                  .accessibilityIdentifier("table.sort." + column.id)
                  TextField(
                    column.label,
                    text: Binding(
                      get: { table.filters[column.id] ?? "" },
                      set: { table.filters[column.id] = $0 })
                  )
                  .accessibilityIdentifier("table.filter." + column.id)
                }
              }
            }
            ForEach(table.visible) { row in
              GridRow {
                Toggle(
                  t("table.select", defaultValue: "Select"),
                  isOn: Binding(
                    get: { table.selection.contains(row.id) },
                    set: { table.select(row.id, selected: $0) })
                )
                .accessibilityIdentifier("table.select.\(row.id)")
                ForEach(table.columns) { column in
                  Text(column.value(row)).accessibilityLabel(Text(column.label)).accessibilityValue(
                    Text(column.value(row)))
                }
              }
            }
          }
        }
        HStack(spacing: theme.spacing) {
          MoleculeButton(t("table.previous", defaultValue: "Previous"), id: "table.previous") {
            table.paginate(to: table.page - 1)
          }
          .disabled(table.page == 0)
          Text(
            t(
              "table.page",
              values: [
                "current": String(min(table.page + 1, table.pageCount)),
                "total": String(table.pageCount),
              ], defaultValue: "{{current}} / {{total}}"))
          MoleculeButton(t("table.next", defaultValue: "Next"), id: "table.next") {
            table.paginate(to: table.page + 1)
          }
          .disabled(table.page + 1 >= table.pageCount)
        }
      }
      .tint(theme.color("primary"))
    }
  }

  public struct MoleculeKanban<Card: Identifiable & Sendable, Content: View>: View
  where Card.ID: Sendable {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var board: KanbanBoard<Card>
    private let content: (Card) -> Content
    private let onError: (Error) -> Void
    public init(
      board: Binding<KanbanBoard<Card>>, onError: @escaping (Error) -> Void,
      @ViewBuilder content: @escaping (Card) -> Content
    ) {
      _board = board
      self.content = content
      self.onError = onError
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(alignment: .top, spacing: theme.spacing) {
          ForEach(board.columns) { column in
            VStack(alignment: .leading, spacing: theme.spacing) {
              Text(column.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
              ForEach(column.cards) { card in
                VStack(alignment: .leading, spacing: theme.spacing) {
                  content(card)
                  Menu(t("kanban.move", defaultValue: "Move to")) {
                    ForEach(board.columns) { target in
                      Button(target.title) {
                        do { try board.move(card.id, to: target.id) } catch { onError(error) }
                      }
                      .disabled(target.full && column.id != target.id)
                      .accessibilityIdentifier("kanban.destination." + target.id)
                    }
                  }.accessibilityIdentifier("kanban.move.\(card.id)")
                }
                .padding(theme.spacing)
                .background(
                  theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
              }
            }
          }
        }
      }.tint(theme.color("primary"))
    }
  }

  public struct MoleculeCalendar: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var schedule: Schedule
    private let onEvent: (Schedule.Event) -> Void
    public init(schedule: Binding<Schedule>, onEvent: @escaping (Schedule.Event) -> Void) {
      _schedule = schedule
      self.onEvent = onEvent
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          MoleculeButton(t("calendar.previous", defaultValue: "Previous"), id: "calendar.previous")
          { schedule.navigate(-1) }
          MoleculeButton(t("calendar.today", defaultValue: "Today"), id: "calendar.today") {
            schedule.date = Date()
          }
          MoleculeButton(t("calendar.next", defaultValue: "Next"), id: "calendar.next") {
            schedule.navigate(1)
          }
        }
        DatePicker(
          t("calendar.date", defaultValue: "Date"), selection: $schedule.date,
          displayedComponents: .date
        )
        .accessibilityIdentifier("calendar.date")
        ForEach(schedule.visible) { event in
          Button {
            onEvent(event)
          } label: {
            HStack(spacing: theme.spacing) {
              Text(event.title)
              Text(event.start, style: .date)
              if !event.allDay { Text(event.start, style: .time) }
            }
          }.accessibilityIdentifier("calendar.event." + event.id)
        }
      }
      .environment(\.calendar, schedule.calendar)
      .environment(\.timeZone, schedule.calendar.timeZone)
      .tint(theme.color("primary"))
    }
  }

  public struct MoleculeChart: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: ChartModel
    private let label: String
    public init(_ model: ChartModel, label: String) {
      self.model = model
      self.label = label
    }
    public var body: some View {
      Chart(model.visible) { series in
        ForEach(model.labels.indices, id: \.self) { i in
          let x = PlottableValue.value(label, model.labels[i])
          let y = PlottableValue.value(series.name, series.values[i])
          switch model.style {
          case .line: LineMark(x: x, y: y).foregroundStyle(by: .value(label, series.name))
          case .bar: BarMark(x: x, y: y).foregroundStyle(by: .value(label, series.name))
          case .area: AreaMark(x: x, y: y).foregroundStyle(by: .value(label, series.name))
          case .scatter: PointMark(x: x, y: y).foregroundStyle(by: .value(label, series.name))
          case .pie, .doughnut:
            if series.values[i] > 0 {
              SectorMark(
                angle: y, innerRadius: model.style == .doughnut ? .inset(theme.spacing) : .automatic
              )
              .foregroundStyle(by: .value(label, model.labels[i]))
            }
          }
        }
      }
      .chartForegroundStyleScale(range: [
        theme.color("primary"), theme.color("success"), theme.color("warning"), theme.color("info"),
        theme.color("error"),
      ])
      .accessibilityLabel(Text(label))
      .frame(minHeight: theme.mediaMinimumHeight)
      .accessibilityIdentifier("chart")
    }
  }
#endif

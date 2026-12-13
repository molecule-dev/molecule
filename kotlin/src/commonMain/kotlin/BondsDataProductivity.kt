@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.isoDayNumber
import kotlinx.datetime.plus
import kotlinx.datetime.todayIn
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.time.Clock
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant

// ============================================================================
// 6. @molecule/app-calendar-fullcalendar
// ============================================================================

data class FullCalendarConfig(
  val defaultView: CalendarView = CalendarView.Month,
  val defaultFirstDay: Int = 0,
  val allowEventOverlap: Boolean = true,
  val minEventDurationMinutes: Int = 30,
) {
  init {
    require(defaultFirstDay in 0..6) { "defaultFirstDay must be between 0 and 6" }
    require(minEventDurationMinutes >= 0) { "minEventDurationMinutes must be non-negative" }
  }
}

private fun deepCloneJsonElement(element: JsonElement): JsonElement =
  when (element) {
    is JsonObject -> JsonObject(element.mapValues { (_, v) -> deepCloneJsonElement(v) })
    is JsonArray -> JsonArray(element.map { deepCloneJsonElement(it) })
    is JsonPrimitive -> element
  }

private fun deepCloneScheduledEvent(event: ScheduledEvent): ScheduledEvent =
  event.copy(metadata = deepCloneJsonElement(event.metadata) as JsonObject)

/** Half-open interval overlap check `[aStart, aEnd)` vs `[bStart, bEnd)`: touching edges do NOT overlap. */
private fun intervalsOverlapHalfOpen(
  aStart: Instant,
  aEnd: Instant,
  bStart: Instant,
  bEnd: Instant,
): Boolean = aStart < bEnd && bStart < aEnd

class FullCalendarInstance(
  override val options: CalendarOptions,
  private val config: FullCalendarConfig = FullCalendarConfig(),
) : CalendarInstance {
  override var date: LocalDate = options.date
    private set
  override var view: CalendarView = options.view
    private set
  private var internalEvents: List<ScheduledEvent> = emptyList()
  private var disposed: Boolean = false

  override val events: List<ScheduledEvent>
    get() = internalEvents.map { deepCloneScheduledEvent(it) }

  init {
    replaceEvents(options.events)
  }

  fun getConfig(): FullCalendarConfig = config

  fun isEditable(): Boolean = options.editable

  fun getFirstDay(): Int = options.firstDay

  fun getLocale(): String = options.locale

  override fun moveTo(value: LocalDate) {
    check(!disposed) { "Calendar instance has been destroyed." }
    date = value
  }

  override fun switchView(value: CalendarView) {
    check(!disposed) { "Calendar instance has been destroyed." }
    view = value
  }

  override fun today() {
    moveTo(Clock.System.todayIn(options.zone))
  }

  private fun step(direction: Int) {
    val nextDate =
      when (view) {
        CalendarView.Month -> date.plus(direction, DateTimeUnit.MONTH)
        CalendarView.Week -> date.plus(direction * 7, DateTimeUnit.DAY)
        CalendarView.Day, CalendarView.Agenda -> date.plus(direction, DateTimeUnit.DAY)
      }
    moveTo(nextDate)
  }

  override fun previous() = step(-1)

  override fun next() = step(1)

  override fun choose(day: LocalDate) {
    moveTo(day)
    options.onDate(day)
  }

  override fun open(id: String) {
    check(!disposed) { "Calendar instance has been destroyed." }
    val found = internalEvents.firstOrNull { it.id == id } ?: return
    options.onEvent(deepCloneScheduledEvent(found))
  }

  fun handleEventClick(id: String) = open(id)

  fun handleDateClick(day: LocalDate) = choose(day)

  override fun days(): List<LocalDate> {
    val start = options.firstDay.takeIf { it > 0 } ?: 7
    val offset = (date.dayOfWeek.isoDayNumber - start + 7) % 7
    return when (view) {
      CalendarView.Month -> monthGrid(date, start)
      CalendarView.Day -> listOf(date)
      CalendarView.Week -> List(7) { date.plus(it - offset, DateTimeUnit.DAY) }
      CalendarView.Agenda -> List(7) { date.plus(it, DateTimeUnit.DAY) }
    }
  }

  override fun on(day: LocalDate): List<ScheduledEvent> {
    val start = day.atStartOfDayIn(options.zone)
    val end = day.plus(1, DateTimeUnit.DAY).atStartOfDayIn(options.zone)
    return internalEvents
      .filter { it.start < end && (it.end > start || it.start == start) }
      .sortedBy { it.start }
      .map { deepCloneScheduledEvent(it) }
  }

  override fun replaceEvents(value: List<ScheduledEvent>) {
    check(!disposed) { "Calendar instance has been destroyed." }
    require(value.distinctBy { it.id }.size == value.size) { "Duplicate calendar event id." }
    internalEvents = value.map { deepCloneScheduledEvent(it) }
  }

  override fun add(event: ScheduledEvent) {
    // Programmatic additions are never blocked by allowEventOverlap.
    replaceEvents(internalEvents + deepCloneScheduledEvent(event))
  }

  override fun remove(id: String) {
    replaceEvents(internalEvents.filterNot { it.id == id })
  }

  override fun update(
    id: String,
    change: (ScheduledEvent) -> ScheduledEvent,
  ) {
    // Programmatic updates are never blocked by allowEventOverlap.
    val next =
      internalEvents.map { existing ->
        if (existing.id == id) {
          val updated = change(deepCloneScheduledEvent(existing))
          require(updated.id == id) { "Event id cannot be changed during update." }
          deepCloneScheduledEvent(updated)
        } else {
          existing
        }
      }
    replaceEvents(next)
  }

  private fun hasCollision(
    movingId: String,
    candidateStart: Instant,
    candidateEnd: Instant,
  ): Boolean {
    if (config.allowEventOverlap) return false
    return internalEvents.any { other ->
      other.id != movingId && intervalsOverlapHalfOpen(candidateStart, candidateEnd, other.start, other.end)
    }
  }

  fun handleEventDrop(
    id: String,
    newStart: Instant,
    newEnd: Instant,
  ): Boolean {
    check(!disposed) { "Calendar instance has been destroyed." }
    if (!options.editable || newEnd < newStart) return false
    val existing = internalEvents.firstOrNull { it.id == id } ?: return false
    if (hasCollision(id, newStart, newEnd)) return false
    val snapshot = deepCloneScheduledEvent(existing)
    update(id) { it.copy(start = newStart, end = newEnd) }
    options.onDrop(CalendarChange(snapshot, newStart, newEnd))
    return true
  }

  fun handleEventResize(
    id: String,
    newStart: Instant,
    newEnd: Instant,
  ): Boolean {
    check(!disposed) { "Calendar instance has been destroyed." }
    if (!options.editable) return false
    val existing = internalEvents.firstOrNull { it.id == id } ?: return false
    val minEnd = newStart + config.minEventDurationMinutes.minutes
    val clampedEnd = if (newEnd < minEnd) minEnd else newEnd
    if (hasCollision(id, newStart, clampedEnd)) return false
    val snapshot = deepCloneScheduledEvent(existing)
    update(id) { it.copy(start = newStart, end = clampedEnd) }
    options.onResize(CalendarChange(snapshot, newStart, clampedEnd))
    return true
  }

  override fun resizeEvent(
    id: String,
    newStart: Instant,
    newEnd: Instant,
  ) {
    handleEventResize(id, newStart, newEnd)
  }

  override fun destroy() {
    internalEvents = emptyList()
    disposed = true
  }
}

class FullCalendarProvider(
  val config: FullCalendarConfig = FullCalendarConfig(),
) {
  val name: String = "fullcalendar"

  fun createCalendar(options: CalendarOptions): FullCalendarInstance = FullCalendarInstance(options, config)

  fun createCalendar(
    events: List<ScheduledEvent>,
    zone: TimeZone = TimeZone.currentSystemDefault(),
    date: LocalDate = Clock.System.todayIn(zone),
    view: CalendarView = config.defaultView,
    firstDay: Int = config.defaultFirstDay,
    locale: String = "en",
    editable: Boolean = false,
    onEvent: (ScheduledEvent) -> Unit = {},
    onDate: (LocalDate) -> Unit = {},
    onDrop: (CalendarChange) -> Unit = {},
    onResize: (CalendarChange) -> Unit = {},
  ): FullCalendarInstance =
    FullCalendarInstance(
      CalendarOptions(
        events = events,
        zone = zone,
        date = date,
        view = view,
        firstDay = firstDay,
        locale = locale,
        editable = editable,
        onEvent = onEvent,
        onDate = onDate,
        onDrop = onDrop,
        onResize = onResize,
      ),
      config,
    )
}

fun createFullCalendarProvider(config: FullCalendarConfig = FullCalendarConfig()): FullCalendarProvider = FullCalendarProvider(config)

// ============================================================================
// 7. @molecule/app-charts-chartjs
// ============================================================================

val CHARTJS_SUPPORTED_TYPES: Set<ChartType> =
  setOf(
    ChartType.Line,
    ChartType.Bar,
    ChartType.Pie,
    ChartType.Doughnut,
    ChartType.Area,
    ChartType.Scatter,
    ChartType.Bubble,
    ChartType.Radar,
    ChartType.Polar,
  )

data class ChartJsDatasetSpec(
  val id: String,
  val label: String,
  val data: List<ChartPoint>,
  val fill: Boolean,
  val hidden: Boolean,
)

data class ChartJsSpec(
  val chartJsType: String,
  val title: String,
  val labels: List<String>,
  val datasets: List<ChartJsDatasetSpec>,
)

class ChartJsInstance internal constructor(
  private val delegate: ChartInstance,
  val chartJsType: String,
  val fill: Boolean,
) {
  var resizeCount: Int = 0
    private set

  val config: ChartConfig
    get() = delegate.config

  val destroyed: Boolean
    get() = delegate.destroyed

  fun getInstance(): ChartInstance = delegate

  fun update(next: ChartConfig) = delegate.update(next)

  fun resize() {
    check(!delegate.destroyed) { "Cannot resize a destroyed Chart.js instance." }
    resizeCount += 1
  }

  fun toBase64Image(mimeType: String = "image/png"): String {
    check(!delegate.destroyed) { "Cannot export a destroyed Chart.js instance." }
    return "data:$mimeType;base64,"
  }

  fun getVisibleDatasets(): List<Int> = delegate.getVisibleDatasets()

  fun showDataset(index: Int) = delegate.showDataset(index)

  fun hideDataset(index: Int) = delegate.hideDataset(index)

  fun toggleDataset(index: Int) = delegate.toggleDataset(index)

  fun setData(
    index: Int,
    points: List<ChartPoint>,
  ) = delegate.setData(index, points)

  fun addDataset(series: ChartSeries) = delegate.addDataset(series)

  fun removeDataset(index: Int) = delegate.removeDataset(index)

  fun addData(
    label: String,
    values: List<Double>,
  ) = delegate.addData(label, values)

  fun removeData(index: Int = (delegate.config.datasets.maxOfOrNull { it.points.size } ?: 0) - 1) = delegate.removeData(index)

  fun destroy() = delegate.destroy()
}

class ChartJsProvider : ChartProvider {
  private val providerName: String = "chartjs"
  private var registered: Boolean = false
  var registrationCount: Int = 0
    private set
  private val plugins = linkedMapOf<String, Any>()
  private val defaults = linkedMapOf<String, Any?>()

  fun getName(): String = providerName

  fun isRegistered(): Boolean = registered

  fun registerPlugin(
    id: String,
    plugin: Any,
  ) {
    require(id.isNotBlank()) { "Plugin id must not be blank." }
    plugins[id] = plugin
  }

  fun getPlugins(): Map<String, Any> = plugins.toMap()

  fun setDefaults(values: Map<String, Any?>) {
    defaults.putAll(values)
  }

  fun getDefaults(): Map<String, Any?> = defaults.toMap()

  fun resolveChartJsType(type: ChartType): String =
    when (type) {
      ChartType.Line -> "line"
      ChartType.Bar -> "bar"
      ChartType.Pie -> "pie"
      ChartType.Doughnut -> "doughnut"
      ChartType.Area -> "line"
      ChartType.Scatter -> "scatter"
      ChartType.Bubble -> "bubble"
      ChartType.Radar -> "radar"
      ChartType.Polar -> "polarArea"
      ChartType.Heatmap,
      ChartType.Treemap,
      ChartType.Funnel,
      ChartType.Gauge,
      ChartType.Candlestick,
      ->
        throw IllegalArgumentException(
          "Chart.js does not support chart type '${type.name.lowercase()}'. " +
            "Supported types are: line, bar, pie, doughnut, area, scatter, bubble, radar, polar. " +
            "Bond an ECharts or specialized chart provider for '${type.name.lowercase()}' charts.",
        )
    }

  fun buildChartJsSpec(
    config: ChartConfig,
    fillOverride: Boolean? = null,
  ): ChartJsSpec {
    val chartJsType = resolveChartJsType(config.type)
    val fill = fillOverride ?: (config.type == ChartType.Area)
    return ChartJsSpec(
      chartJsType = chartJsType,
      title = config.title,
      labels = config.labels.toList(),
      datasets =
        config.datasets.map { ds ->
          ChartJsDatasetSpec(
            id = ds.id,
            label = ds.label,
            data = ds.points.toList(),
            fill = fill,
            hidden = ds.hidden,
          )
        },
    )
  }

  private fun ensureRegistered() {
    if (!registered) {
      registered = true
      registrationCount += 1
    }
  }

  override fun createChart(config: ChartConfig): ChartInstance {
    resolveChartJsType(config.type)
    ensureRegistered()
    return ChartInstance(config)
  }

  fun createChartJsInstance(
    config: ChartConfig,
    fillOverride: Boolean? = null,
  ): ChartJsInstance {
    val spec = buildChartJsSpec(config, fillOverride)
    ensureRegistered()
    return ChartJsInstance(
      delegate = ChartInstance(config),
      chartJsType = spec.chartJsType,
      fill = spec.datasets.firstOrNull()?.fill ?: (fillOverride ?: (config.type == ChartType.Area)),
    )
  }
}

fun createChartJsProvider(): ChartJsProvider = ChartJsProvider()

// ============================================================================
// 8. @molecule/app-client-search-minisearch
// ============================================================================

enum class MinisearchCombineWith { AND, OR }

data class MinisearchConfig(
  val combineWith: MinisearchCombineWith = MinisearchCombineWith.AND,
)

private fun minisearchTokenize(raw: String): List<String> =
  raw
    .lowercase()
    .map { if (it.isLetterOrDigit()) it else ' ' }
    .joinToString("")
    .split(' ')
    .filter { it.isNotEmpty() }

private fun minisearchEditDistanceWithin(
  a: String,
  b: String,
  maxDistance: Int,
): Boolean {
  if (maxDistance <= 0 || abs(a.length - b.length) > maxDistance) return false
  var previous = IntArray(b.length + 1) { it }
  var next = IntArray(b.length + 1)
  for (i in a.indices) {
    val ch = a[i]
    next[0] = i + 1
    var rowMin = next[0]
    for (j in b.indices) {
      val cost = if (ch == b[j]) 0 else 1
      val best = minOf(next[j] + 1, previous[j + 1] + 1, previous[j] + cost)
      next[j + 1] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > maxDistance) return false
    val tmp = previous
    previous = next
    next = tmp
  }
  return previous[b.length] <= maxDistance
}

private class MinisearchIndex<T>(
  docs: List<T>,
  override val options: SearchOptions<T>,
  private val config: MinisearchConfig,
) : ClientSearchIndex<T> {
  private data class IndexedEntry<T>(
    val doc: T,
    val texts: Map<String, String>,
    val tokens: Map<String, List<String>>,
  )

  private val docsById = linkedMapOf<String, IndexedEntry<T>>()
  override val size: Int
    get() = docsById.size

  init {
    for (doc in docs) {
      add(doc)
    }
  }

  private fun buildEntry(doc: T): IndexedEntry<T> {
    val texts = options.fields.associateWith { field -> options.extract(doc, field) }
    val tokens = texts.mapValues { (_, text) -> minisearchTokenize(text) }
    return IndexedEntry(doc, texts, tokens)
  }

  override fun add(doc: T) {
    val id = options.id(doc)
    if (id in docsById) {
      throw IllegalArgumentException(
        "@molecule/app-client-search-minisearch: id \"$id\" is already indexed; use replace()",
      )
    }
    docsById[id] = buildEntry(doc)
  }

  override fun replace(doc: T) {
    val id = options.id(doc)
    docsById[id] = buildEntry(doc)
  }

  override fun remove(id: String) {
    docsById.remove(id)
  }

  private fun passesConstraints(
    entry: IndexedEntry<T>,
    query: SearchQuery,
  ): Boolean {
    if (query.filters.any { filter -> !filter.accepts(options.values(entry.doc, filter.field)) }) {
      return false
    }
    if (query.phrases.any { phrase -> entry.texts.values.none { text -> text.contains(phrase, ignoreCase = true) } }) {
      return false
    }
    if (query.exclude.isNotEmpty() &&
      entry.texts.values.any { text -> highlightMatches(text, query.exclude).any { it.hit } }
    ) {
      return false
    }
    return true
  }

  override fun search(query: SearchQuery): List<SearchHit<T>> {
    val trimmedText = query.text.trim()
    val hits: List<SearchHit<T>> =
      if (trimmedText.isEmpty()) {
        // Browse mode: return matching docs in insertion order with score 0.0.
        docsById.entries.mapNotNull { (id, entry) ->
          if (!passesConstraints(entry, query)) {
            null
          } else {
            SearchHit(id = id, score = 0.0, doc = entry.doc, terms = emptySet(), fields = emptySet())
          }
        }
      } else {
        val typedTerms = minisearchTokenize(trimmedText)
        val termCount = typedTerms.size
        val distinctTerms = typedTerms.distinct()
        val candidates =
          docsById.entries.mapNotNull { (id, entry) ->
            if (!passesConstraints(entry, query)) return@mapNotNull null
            val matchedTerms = linkedSetOf<String>()
            val matchedFields = linkedSetOf<String>()
            var score = 0.0
            for (term in distinctTerms) {
              val fuzzyMax =
                if (options.fuzzy > 0.0) {
                  (options.fuzzy * term.length).roundToInt()
                } else {
                  0
                }
              for ((field, fieldTokens) in entry.tokens) {
                var bestTermWeight = 0.0
                for (token in fieldTokens) {
                  val weight =
                    when {
                      token == term -> 1.0
                      options.prefix && token.startsWith(term) -> 0.8
                      fuzzyMax > 0 && minisearchEditDistanceWithin(token, term, fuzzyMax) -> 0.5
                      else -> 0.0
                    }
                  if (weight > bestTermWeight) bestTermWeight = weight
                }
                if (bestTermWeight > 0.0) {
                  matchedTerms += term
                  matchedFields += field
                  score += bestTermWeight * (options.boost[field] ?: 1.0)
                }
              }
            }
            if (matchedTerms.isEmpty()) {
              null
            } else {
              SearchHit(id = id, score = score, doc = entry.doc, terms = matchedTerms, fields = matchedFields)
            }
          }

        val combined: List<SearchHit<T>> =
          if (config.combineWith == MinisearchCombineWith.AND) {
            val allMatched = candidates.filter { it.terms.size == distinctTerms.size }
            if (allMatched.isNotEmpty()) {
              allMatched
            } else {
              // Fallback to OR keeping hits matching at least half of typed terms.
              candidates.filter { it.terms.size * 2 >= termCount }
            }
          } else {
            candidates
          }

        val normalizedPhrase = trimmedText.lowercase().replace(Regex("\\s+"), " ")
        val boosted =
          if (' ' in normalizedPhrase) {
            combined.map { hit ->
              val entry = docsById.getValue(hit.id)
              val hasPhrase =
                entry.texts.values.any { text ->
                  text.lowercase().replace(Regex("\\s+"), " ").contains(normalizedPhrase)
                }
              if (hasPhrase) hit.copy(score = hit.score * 2.5) else hit
            }
          } else {
            combined
          }
        boosted.sortedByDescending { it.score }
      }

    val limit = query.limit
    return if (limit != null) hits.take(limit.coerceAtLeast(0)) else hits
  }

  override fun suggest(
    prefix: String,
    limit: Int,
  ): List<String> {
    val clean = prefix.trim().lowercase()
    if (clean.isEmpty() || limit <= 0) return emptyList()
    val fuzzyMax = if (options.fuzzy > 0.0) (options.fuzzy * clean.length).roundToInt() else 0
    val scored = linkedMapOf<String, Int>()
    for (entry in docsById.values) {
      for (tokens in entry.tokens.values) {
        for (token in tokens) {
          val rank =
            when {
              token == clean -> 3
              token.startsWith(clean) -> 2
              fuzzyMax > 0 && minisearchEditDistanceWithin(token, clean, fuzzyMax) -> 1
              else -> 0
            }
          if (rank > 0) {
            val prev = scored[token] ?: 0
            if (rank > prev) scored[token] = rank
          }
        }
      }
    }
    return scored.entries
      .sortedByDescending { it.value }
      .map { it.key }
      .take(limit)
  }
}

class MinisearchProvider(
  val config: MinisearchConfig = MinisearchConfig(),
) : ClientSearchProvider {
  override val name: String = "minisearch"

  override fun <T> createIndex(
    docs: List<T>,
    options: SearchOptions<T>,
  ): ClientSearchIndex<T> = MinisearchIndex(docs, options, config)
}

fun createMinisearchProvider(config: MinisearchConfig = MinisearchConfig()): MinisearchProvider = MinisearchProvider(config)

// ============================================================================
// 9. @molecule/app-code-editor-monaco
// ============================================================================

const val LSP_MAX_DOCUMENT_CHARS: Int = 250_000

fun lspCanCarry(text: String): Boolean = text.length <= LSP_MAX_DOCUMENT_CHARS

fun interface LspTransport {
  fun send(message: JsonObject)
}

class LspClient(
  private val transport: LspTransport,
) {
  private var nextRequestId: Int = 1
  private val pendingRequests = mutableMapOf<Int, CompletableDeferred<JsonElement?>>()
  private val diagnosticsListeners = mutableListOf<(uri: String, diagnostics: List<EditorDiagnostic>) -> Unit>()
  var isInitialized: Boolean = false
    private set
  var isShutdown: Boolean = false
    private set

  private fun sendRequestAsync(
    method: String,
    params: JsonObject,
  ): CompletableDeferred<JsonElement?> {
    check(!isShutdown) { "LSP client has already been shut down." }
    val id = nextRequestId++
    val deferred = CompletableDeferred<JsonElement?>()
    pendingRequests[id] = deferred
    transport.send(
      buildJsonObject {
        put("jsonrpc", JsonPrimitive("2.0"))
        put("id", JsonPrimitive(id))
        put("method", JsonPrimitive(method))
        put("params", params)
      },
    )
    return deferred
  }

  private fun sendNotification(
    method: String,
    params: JsonObject,
  ) {
    transport.send(
      buildJsonObject {
        put("jsonrpc", JsonPrimitive("2.0"))
        put("method", JsonPrimitive(method))
        put("params", params)
      },
    )
  }

  suspend fun initialize(
    rootUri: String,
    capabilities: JsonObject = JsonObject(emptyMap()),
  ): JsonElement? {
    val result =
      sendRequestAsync(
        method = "initialize",
        params =
          buildJsonObject {
            put("rootUri", JsonPrimitive(rootUri))
            put("capabilities", capabilities)
          },
      ).await()
    isInitialized = true
    sendNotification("initialized", JsonObject(emptyMap()))
    return result
  }

  fun didOpen(
    uri: String,
    languageId: String,
    version: Int,
    text: String,
  ): Boolean {
    if (isShutdown || !lspCanCarry(text)) return false
    sendNotification(
      method = "textDocument/didOpen",
      params =
        buildJsonObject {
          put(
            "textDocument",
            buildJsonObject {
              put("uri", JsonPrimitive(uri))
              put("languageId", JsonPrimitive(languageId))
              put("version", JsonPrimitive(version))
              put("text", JsonPrimitive(text))
            },
          )
        },
    )
    return true
  }

  fun didChange(
    uri: String,
    version: Int,
    text: String,
  ): Boolean {
    if (isShutdown || !lspCanCarry(text)) return false
    sendNotification(
      method = "textDocument/didChange",
      params =
        buildJsonObject {
          put(
            "textDocument",
            buildJsonObject {
              put("uri", JsonPrimitive(uri))
              put("version", JsonPrimitive(version))
            },
          )
          put(
            "contentChanges",
            JsonArray(
              listOf(
                buildJsonObject {
                  put("text", JsonPrimitive(text))
                },
              ),
            ),
          )
        },
    )
    return true
  }

  fun didClose(uri: String) {
    if (isShutdown) return
    sendNotification(
      method = "textDocument/didClose",
      params =
        buildJsonObject {
          put(
            "textDocument",
            buildJsonObject {
              put("uri", JsonPrimitive(uri))
            },
          )
        },
    )
  }

  private fun positionParams(
    uri: String,
    position: EditorPosition,
  ): JsonObject =
    buildJsonObject {
      put("textDocument", buildJsonObject { put("uri", JsonPrimitive(uri)) })
      put(
        "position",
        buildJsonObject {
          put("line", JsonPrimitive((position.line - 1).coerceAtLeast(0)))
          put("character", JsonPrimitive((position.column - 1).coerceAtLeast(0)))
        },
      )
    }

  suspend fun completion(
    uri: String,
    position: EditorPosition,
  ): JsonElement? = sendRequestAsync("textDocument/completion", positionParams(uri, position)).await()

  suspend fun hover(
    uri: String,
    position: EditorPosition,
  ): JsonElement? = sendRequestAsync("textDocument/hover", positionParams(uri, position)).await()

  suspend fun definition(
    uri: String,
    position: EditorPosition,
  ): JsonElement? = sendRequestAsync("textDocument/definition", positionParams(uri, position)).await()

  fun onDiagnostics(listener: (uri: String, diagnostics: List<EditorDiagnostic>) -> Unit): () -> Unit {
    diagnosticsListeners += listener
    return { diagnosticsListeners.remove(listener) }
  }

  fun receiveMessage(message: JsonObject) {
    val responseId = message["id"]?.jsonPrimitive?.intOrNull
    if (responseId != null && ("result" in message || "error" in message)) {
      val deferred = pendingRequests.remove(responseId) ?: return
      val errorObj = message["error"]
      if (errorObj != null && errorObj !is JsonNull) {
        val msg =
          if (errorObj is JsonObject) {
            errorObj["message"]?.jsonPrimitive?.contentOrNull ?: "LSP error"
          } else {
            errorObj.toString()
          }
        deferred.completeExceptionally(IllegalStateException(msg))
      } else {
        deferred.complete(message["result"])
      }
      return
    }
    val method = message["method"]?.jsonPrimitive?.contentOrNull
    if (method == "textDocument/publishDiagnostics") {
      val params = message["params"]?.jsonObject ?: return
      val uri = params["uri"]?.jsonPrimitive?.contentOrNull ?: return
      val path = uri.removePrefix("file://")
      val rawDiags = params["diagnostics"]?.jsonArray ?: JsonArray(emptyList())
      val parsed =
        rawDiags.mapNotNull { elem ->
          val obj = elem as? JsonObject ?: return@mapNotNull null
          val rangeStart = obj["range"]?.jsonObject?.get("start")?.jsonObject
          val line = (rangeStart?.get("line")?.jsonPrimitive?.intOrNull ?: 0) + 1
          val col = (rangeStart?.get("character")?.jsonPrimitive?.intOrNull ?: 0) + 1
          val msg = obj["message"]?.jsonPrimitive?.contentOrNull ?: ""
          val severity =
            when (obj["severity"]?.jsonPrimitive?.intOrNull) {
              1 -> EditorDiagnosticSeverity.Error
              2 -> EditorDiagnosticSeverity.Warning
              3 -> EditorDiagnosticSeverity.Info
              4 -> EditorDiagnosticSeverity.Hint
              else -> EditorDiagnosticSeverity.Error
            }
          val source = obj["source"]?.jsonPrimitive?.contentOrNull ?: "lsp"
          EditorDiagnostic(
            path = path,
            line = line,
            column = col,
            message = msg,
            severity = severity,
            source = source,
          )
        }
      for (listener in diagnosticsListeners.toList()) {
        listener(uri, parsed)
      }
    }
  }

  suspend fun shutdown() {
    if (isShutdown) return
    val result = sendRequestAsync("shutdown", JsonObject(emptyMap()))
    result.await()
    sendNotification("exit", JsonObject(emptyMap()))
    isShutdown = true
    isInitialized = false
    for (deferred in pendingRequests.values.toList()) {
      deferred.cancel()
    }
    pendingRequests.clear()
  }
}

data class MonacoConfig(
  val defaultTheme: String = "molecule-dark",
  val fontFamily: String = "monospace",
  val fontSize: Int = 14,
  val tabSize: Int = 2,
  val tsxHighlighting: Boolean = true,
  val diagnosticsDebounceMs: Long = 500L,
)

class MonacoEditorProvider(
  val monacoConfig: MonacoConfig = MonacoConfig(),
  lspClient: LspClient? = null,
) : EditorProvider {
  override val name: String = "monaco"

  private data class ModelState(
    val file: EditorFile,
    val content: String,
    val version: Int = 1,
    val cursor: EditorPosition = EditorPosition(1, 1),
    val isDiff: Boolean = false,
  )

  private data class MarkerEntry(
    val owner: String,
    val diagnostic: EditorDiagnostic,
  )

  private val models = linkedMapOf<String, ModelState>()
  private val diffs = linkedMapOf<String, DiffFile>()
  private val pendingSilentContent = mutableMapOf<String, String>()
  private val staleModelPaths = mutableSetOf<String>()
  private val extraLibs = linkedMapOf<String, String>()
  private val markersByPath = mutableMapOf<String, MutableList<MarkerEntry>>()
  private val changeListeners = mutableSetOf<(EditorChange) -> Unit>()
  private val fixWithAIListeners = mutableSetOf<(FixWithAIRequest) -> Unit>()
  private var fileResolver: ((String) -> EditorFile?)? = null
  private var currentLspClient: LspClient? = lspClient
  private var lspDiagnosticsUnsub: (() -> Unit)? = null
  private var editorConfig: EditorConfig =
    EditorConfig(
      theme = monacoConfig.defaultTheme,
      fontFamily = monacoConfig.fontFamily,
      fontSize = monacoConfig.fontSize,
      tabSize = monacoConfig.tabSize,
    )

  var mountGeneration: Int = 0
    private set
  var isMounted: Boolean = false
    private set
  var focused: Boolean = false
    private set
  var activeFile: String? = null
    private set
  var tsxHighlightingRegistered: Boolean = false
    private set
  val diffValidationDecorations: String = "off"

  init {
    attachLspDiagnostics(lspClient)
  }

  private fun attachLspDiagnostics(client: LspClient?) {
    lspDiagnosticsUnsub?.invoke()
    lspDiagnosticsUnsub =
      client?.onDiagnostics { uri, diagnostics ->
        val path = uri.removePrefix("file://")
        setMarkers(path, owner = "lsp", diagnostics = diagnostics)
      }
  }

  fun setLspClient(client: LspClient?) {
    currentLspClient = client
    attachLspDiagnostics(client)
  }

  fun getLspClient(): LspClient? = currentLspClient

  fun isMountCurrent(generation: Int): Boolean = isMounted && mountGeneration == generation

  fun registerTsxHighlighting() {
    tsxHighlightingRegistered = true
  }

  fun beginMount(): Int {
    mountGeneration += 1
    return mountGeneration
  }

  fun completeMount(
    generation: Int,
    config: EditorConfig = editorConfig,
  ): Boolean {
    if (generation != mountGeneration) return false
    editorConfig = config
    isMounted = true
    if (monacoConfig.tsxHighlighting) registerTsxHighlighting()
    return true
  }

  override fun mount(config: EditorConfig) {
    val gen = beginMount()
    completeMount(gen, config)
  }

  override fun dispose() {
    mountGeneration += 1
    isMounted = false
    focused = false
    activeFile = null
    models.clear()
    diffs.clear()
    pendingSilentContent.clear()
    staleModelPaths.clear()
    extraLibs.clear()
    markersByPath.clear()
    // Retain changeListeners across dispose/remount (Monaco invariant).
  }

  private fun clampPosition(
    content: String,
    position: EditorPosition,
  ): EditorPosition {
    val lines = content.split('\n')
    val clampedLine = position.line.coerceIn(1, lines.size)
    val maxCol = lines[clampedLine - 1].length + 1
    val clampedCol = position.column.coerceIn(1, maxCol)
    return EditorPosition(clampedLine, clampedCol)
  }

  override fun openFile(file: EditorFile) {
    require(file.path.isNotBlank()) { "EditorFile.path must not be blank." }
    val existing = models[file.path]
    if (existing == null) {
      if (file.isPreview) {
        val prevPreview = models.values.firstOrNull { it.file.isPreview && !it.file.isDirty }
        if (prevPreview != null) closeFile(prevPreview.file.path)
      }
      models[file.path] = ModelState(file = file, content = file.content, version = 1)
      currentLspClient?.didOpen("file://${file.path}", file.language ?: "plaintext", 1, file.content)
    } else if (!file.isPreview && existing.file.isPreview) {
      models[file.path] = existing.copy(file = existing.file.copy(isPreview = false))
    }
    activeFile = file.path
    flushStaleIfNeeded(file.path)
  }

  override fun closeFile(path: String) {
    val keys = models.keys.toList()
    val index = keys.indexOf(path)
    if (index < 0) return
    models.remove(path)
    diffs.remove(path)
    pendingSilentContent.remove(path)
    staleModelPaths.remove(path)
    markersByPath.remove(path)
    currentLspClient?.didClose("file://$path")
    if (activeFile == path) {
      val remaining = models.keys.toList()
      activeFile = remaining.getOrNull(index) ?: remaining.lastOrNull()
      activeFile?.let { flushStaleIfNeeded(it) }
    }
  }

  private fun flushStaleIfNeeded(path: String) {
    val pending = pendingSilentContent.remove(path) ?: return
    staleModelPaths.remove(path)
    val state = models[path] ?: return
    val clamped = clampPosition(pending, state.cursor)
    models[path] =
      state.copy(
        file = state.file.copy(content = pending),
        content = pending,
        cursor = clamped,
      )
  }

  fun isModelStale(path: String): Boolean = path in staleModelPaths

  override fun getContent(path: String?): String? {
    val target = path ?: activeFile ?: return null
    return pendingSilentContent[target] ?: models[target]?.content
  }

  override fun setContent(
    path: String,
    content: String,
  ) {
    val state = models[path] ?: return
    if (editorConfig.readOnly || state.isDiff) return
    pendingSilentContent.remove(path)
    staleModelPaths.remove(path)
    if (state.content == content) return
    val nextVersion = state.version + 1
    val clamped = clampPosition(content, state.cursor)
    // Editing promotes preview tab to pinned and marks dirty.
    val updatedFile = state.file.copy(content = content, isPreview = false, isDirty = true)
    models[path] = state.copy(file = updatedFile, content = content, version = nextVersion, cursor = clamped)
    currentLspClient?.didChange("file://$path", nextVersion, content)
    val change = EditorChange(path = path, content = content, version = nextVersion)
    for (listener in changeListeners.toList()) {
      listener(change)
    }
  }

  override fun setContentSilent(
    path: String,
    content: String,
  ) {
    val state = models[path] ?: return
    if (path != activeFile) {
      pendingSilentContent[path] = content
      staleModelPaths += path
      return
    }
    val clamped = clampPosition(content, state.cursor)
    models[path] =
      state.copy(
        file = state.file.copy(content = content),
        content = content,
        cursor = clamped,
      )
  }

  override fun getCursorPosition(): EditorPosition? {
    val path = activeFile ?: return null
    return models[path]?.cursor
  }

  override fun setCursorPosition(position: EditorPosition) {
    val path = activeFile ?: return
    val state = models[path] ?: return
    val clamped = clampPosition(state.content, position)
    models[path] = state.copy(cursor = clamped)
  }

  override fun focus() {
    focused = true
  }

  override fun onChange(listener: (EditorChange) -> Unit): () -> Unit {
    changeListeners += listener
    return { changeListeners.remove(listener) }
  }

  override val tabs: List<EditorTab>
    get() =
      models.values.map { state ->
        val path = state.file.path
        val lspMarkers = markersByPath[path].orEmpty().filter { it.owner == "lsp" }.map { it.diagnostic }
        val summary =
          EditorDiagnosticsSummary(
            errors = lspMarkers.count { it.severity == EditorDiagnosticSeverity.Error },
            warnings = lspMarkers.count { it.severity == EditorDiagnosticSeverity.Warning },
          )
        EditorTab(
          path = path,
          label = path.substringAfterLast('/'),
          isActive = path == activeFile,
          isDirty = state.file.isDirty,
          isPreview = state.file.isPreview,
          isDiff = state.isDiff,
          diagnostics = summary,
        )
      }

  override fun setActiveTab(path: String) {
    require(path in models) { "Tab '$path' is not open." }
    activeFile = path
    flushStaleIfNeeded(path)
  }

  override fun updateConfig(config: EditorConfig) {
    editorConfig = config
  }

  override fun getConfig(): EditorConfig = editorConfig

  override fun pinTab(path: String) {
    val state = models[path] ?: return
    if (state.file.isPreview) {
      models[path] = state.copy(file = state.file.copy(isPreview = false))
    }
  }

  override fun markSaved(path: String) {
    val state = models[path] ?: return
    models[path] = state.copy(file = state.file.copy(isDirty = false))
  }

  override fun openDiff(diff: DiffFile) {
    require(diff.path.isNotBlank()) { "DiffFile.path must not be blank." }
    val prevPreview = models.values.firstOrNull { it.file.isPreview && !it.file.isDirty && it.file.path != diff.path }
    if (prevPreview != null) closeFile(prevPreview.file.path)
    diffs[diff.path] = diff
    val file = EditorFile(diff.path, diff.modified, diff.language, isPreview = true, isDirty = false)
    models[diff.path] = ModelState(file = file, content = diff.modified, isDiff = true)
    activeFile = diff.path
  }

  override fun closeDiff(path: String) {
    if (path in diffs) {
      diffs.remove(path)
      if (models[path]?.isDiff == true) closeFile(path)
    }
  }

  fun getDiff(path: String): DiffFile? = diffs[path]

  fun addExtraLib(
    content: String,
    filePath: String,
  ) {
    require(filePath.isNotBlank()) { "Extra lib filePath must not be blank." }
    extraLibs[filePath] = content
  }

  fun clearExtraLibs() {
    extraLibs.clear()
  }

  fun getExtraLibs(): Map<String, String> = extraLibs.toMap()

  fun setMarkers(
    path: String,
    owner: String,
    diagnostics: List<EditorDiagnostic>,
  ) {
    val list = markersByPath.getOrPut(path) { mutableListOf() }
    list.removeAll { it.owner == owner }
    for (diag in diagnostics) {
      list += MarkerEntry(owner, diag)
    }
  }

  override fun getDiagnostics(path: String?): List<EditorDiagnostic> =
    if (path != null) {
      markersByPath[path].orEmpty().map { it.diagnostic }
    } else {
      markersByPath.values.flatten().map { it.diagnostic }
    }

  fun setFileResolver(resolver: ((String) -> EditorFile?)?) {
    fileResolver = resolver
  }

  fun navigateToFile(
    path: String,
    position: EditorPosition? = null,
  ): Boolean {
    if (path !in models) {
      val resolved = fileResolver?.invoke(path) ?: return false
      openFile(resolved)
    } else {
      setActiveTab(path)
    }
    if (position != null) {
      setCursorPosition(position)
    }
    return true
  }

  fun onFixWithAI(listener: (FixWithAIRequest) -> Unit): () -> Unit {
    fixWithAIListeners += listener
    return { fixWithAIListeners.remove(listener) }
  }

  fun triggerFixWithAI(selection: EditorSelection? = null): FixWithAIRequest? {
    val path = activeFile ?: return null
    val state = models[path] ?: return null
    val lines = state.content.split('\n')
    val startLine = (selection?.start?.line ?: state.cursor.line).coerceIn(1, lines.size)
    val endLine = (selection?.end?.line ?: state.cursor.line).coerceIn(startLine, lines.size)
    val selectedCode =
      if (selection != null) {
        if (startLine == endLine) {
          val lineText = lines[startLine - 1]
          val fromCol = (selection.start.column - 1).coerceIn(0, lineText.length)
          val toCol = (selection.end.column - 1).coerceIn(fromCol, lineText.length)
          lineText.substring(fromCol, toCol)
        } else {
          lines.subList(startLine - 1, endLine).joinToString("\n")
        }
      } else {
        lines[startLine - 1]
      }
    val ctxStart = (startLine - 3).coerceAtLeast(1)
    val ctxEnd = (endLine + 3).coerceAtMost(lines.size)
    val contextCode = lines.subList(ctxStart - 1, ctxEnd).joinToString("\n")
    val diags = getDiagnostics(path)
    val request =
      FixWithAIRequest(
        path = path,
        selectedCode = selectedCode,
        contextCode = contextCode,
        diagnostics = diags,
      )
    for (listener in fixWithAIListeners.toList()) {
      listener(request)
    }
    return request
  }
}

fun createMonacoProvider(
  config: MonacoConfig = MonacoConfig(),
  lspClient: LspClient? = null,
): MonacoEditorProvider = MonacoEditorProvider(config, lspClient)

// ============================================================================
// 10. @molecule/app-command-palette-cmdk
// ============================================================================

data class CmdkConfig(
  val defaultFuzzyMatch: Boolean = true,
  val defaultLoop: Boolean = true,
)

private fun cmdkScore(
  query: String,
  target: String,
  fuzzyMatch: Boolean,
): Double {
  if (query.isEmpty()) return 1.0
  if (target.isEmpty()) return 0.0
  if (target.contains(query, ignoreCase = true)) {
    return 2.0 + query.length.toDouble() / target.length.toDouble()
  }
  if (!fuzzyMatch) return 0.0
  var qIdx = 0
  for (ch in target) {
    if (ch.equals(query[qIdx], ignoreCase = true)) {
      qIdx += 1
      if (qIdx == query.length) return 1.0
    }
  }
  return 0.0
}

class CmdkPaletteInstance(
  private val options: CommandOptions,
  private val config: CmdkConfig = CmdkConfig(),
) : CommandPalette {
  private var groups: List<CommandGroup> = options.groups.toList()
  private val pages = options.pages.associateBy { it.id }.toMutableMap()
  override var isOpen: Boolean = false
    private set
  override var query: String = ""
    private set
  override var pageStack: List<String> = listOf("root")
    private set
  override val currentPage: String
    get() = pageStack.last()
  override val title: String?
    get() = pages[currentPage]?.label
  override val placeholder: String?
    get() = pages[currentPage]?.placeholder ?: options.placeholder
  override val loop: Boolean
    get() = if (!options.loop) false else config.defaultLoop

  fun getConfig(): CmdkConfig = config

  fun loopEnabled(): Boolean = loop

  fun currentPlaceholder(): String? = placeholder

  override fun open() {
    if (!isOpen) {
      isOpen = true
      options.onOpen()
    }
  }

  override fun close() {
    if (isOpen) {
      isOpen = false
      query = ""
      pageStack = listOf("root")
      options.onClose()
    }
  }

  override fun toggle() {
    if (isOpen) close() else open()
  }

  override fun search(text: String) {
    query = text
    options.onSearch(text)
  }

  fun scoreCommand(
    queryText: String,
    item: CommandItem,
  ): Double {
    val customFilter = options.filter
    if (customFilter != null) return customFilter(queryText, item)
    val candidates = listOf(item.label) + item.keywords
    return candidates.maxOf { candidate -> cmdkScore(queryText, candidate, config.defaultFuzzyMatch) }
  }

  override fun filteredGroups(): List<CommandGroup> {
    val activeGroups = pages[currentPage]?.groups ?: groups
    return activeGroups.sortedByDescending { it.priority }.mapNotNull { group ->
      if (query.isEmpty()) {
        group.copy(commands = group.commands.sortedByDescending { it.priority })
      } else {
        val scored =
          group.commands
            .map { item -> item to scoreCommand(query, item) }
            .filter { it.second > 0.0 }
            .sortedWith(compareByDescending<Pair<CommandItem, Double>> { it.second }.thenByDescending { it.first.priority })
            .map { it.first }
        if (scored.isEmpty()) null else group.copy(commands = scored)
      }
    }
  }

  override fun pushPage(id: String) {
    if (id in pages) {
      pageStack = pageStack + id
      query = ""
    }
  }

  override fun popPage(): Boolean {
    if (pageStack.size <= 1) return false
    pageStack = pageStack.dropLast(1)
    query = ""
    return true
  }

  override fun setRootGroups(value: List<CommandGroup>) {
    groups = value.toList()
  }

  override fun addGroup(group: CommandGroup) {
    if (groups.none { it.id == group.id }) {
      groups = groups + group
    } else {
      groups =
        groups.map { existing ->
          if (existing.id != group.id) {
            existing
          } else {
            existing.copy(commands = (existing.commands + group.commands).distinctBy { it.id })
          }
        }
    }
  }

  override fun removeGroup(id: String) {
    groups = groups.filterNot { it.id == id }
  }

  override fun addCommand(
    groupId: String,
    item: CommandItem,
  ) {
    groups =
      groups.map { group ->
        if (group.id != groupId) group else group.copy(commands = (group.commands + item).distinctBy { it.id })
      }
  }

  override fun removeCommand(id: String) {
    groups = groups.map { group -> group.copy(commands = group.commands.filterNot { it.id == id }) }
  }

  fun executeCommand(id: String): Boolean {
    val activeGroups = pages[currentPage]?.groups ?: groups
    val item = activeGroups.flatMap { it.commands }.firstOrNull { it.id == id } ?: return false
    if (item.disabled) return false
    val nextPage = item.onSelect()
    if (nextPage != null) {
      pushPage(nextPage)
    }
    return true
  }

  override fun execute(id: String) {
    executeCommand(id)
  }

  override fun destroy() {
    groups = emptyList()
    pages.clear()
    pageStack = listOf("root")
    query = ""
    isOpen = false
  }
}

class CmdkCommandPaletteProvider(
  val config: CmdkConfig = CmdkConfig(),
) : CommandPaletteProvider {
  val name: String = "cmdk"

  override fun createPalette(options: CommandOptions): CmdkPaletteInstance = CmdkPaletteInstance(options, config)
}

fun createCmdkProvider(config: CmdkConfig = CmdkConfig()): CmdkCommandPaletteProvider = CmdkCommandPaletteProvider(config)

// ============================================================================
// 11. @molecule/app-data-table-tanstack
// ============================================================================

data class TanStackTableConfig(
  val debug: Boolean = false,
)

class TanStackDataTable<T>(
  options: TableOptions<T>,
  val config: TanStackTableConfig = TanStackTableConfig(),
) : DataTable<T> {
  private var data: List<T> = options.data.toList()
  private var pageSizeState: Int? = options.pageSize
  private var pageIndex: Int = options.initialPage
  private var onChangeCallback: ((DataTable<T>) -> Unit)? = options.onChange
  private var onClickCallback: ((T, Int) -> Unit)? = options.onClick
  private val multiSelection: Boolean = options.multiSelection
  private val multiSort: Boolean = options.multiSort
  private var disposed: Boolean = false

  override val pageSizes: List<Int> = options.pageSizes.toList()
  override val paginated: Boolean
    get() = pageSizeState != null
  override val total: Int
    get() = data.size
  override var columns: List<TableColumn<T>> = options.columns.toList()
    private set
  override var sorting: List<TableSort> = options.sorting.toList()
    private set
  override var filters: Map<String, String> = options.filters.toMap()
    private set
  override var selectedIndices: Set<Int> = options.initialSelection.toSet()
    private set

  override val selectedRows: List<T>
    get() = selectedIndices.sorted().mapNotNull { idx -> data.getOrNull(idx) }

  override val filteredRows: List<IndexedValue<T>>
    get() =
      data.withIndex().filter { row ->
        columns.all { col ->
          !col.filterable || filters[col.id]?.let { query -> col.matches(row.value, query) } != false
        }
      }

  private fun computePageCount(rowCount: Int): Int {
    if (rowCount == 0) return 0
    val sz = pageSizeState ?: return 1
    return (rowCount - 1) / sz + 1
  }

  override val pagination: TablePage
    get() {
      val count = filteredRows.size
      return TablePage(
        page = pageIndex,
        pageSize = pageSizeState ?: count.coerceAtLeast(1),
        pageCount = computePageCount(count),
        totalRows = count,
      )
    }

  override val rows: List<IndexedValue<T>>
    get() {
      val activeComparators =
        sorting.mapNotNull { sortSpec ->
          columns
            .firstOrNull { it.sortable && it.id == sortSpec.column }
            ?.comparator
            ?.let { cmp -> if (sortSpec.descending) cmp.reversed() else cmp }
        }
      val sorted =
        if (activeComparators.isEmpty()) {
          filteredRows
        } else {
          filteredRows.sortedWith { a, b ->
            for (cmp in activeComparators) {
              val res = cmp.compare(a.value, b.value)
              if (res != 0) return@sortedWith res
            }
            0
          }
        }
      val sz = pageSizeState
      return if (sz != null) sorted.drop(pageIndex * sz).take(sz) else sorted
    }

  init {
    require(options.pageSize == null || options.pageSize > 0) { "pageSize must be positive." }
    require(pageSizes.all { it > 0 }) { "All pageSizes must be positive." }
    require(columns.map { it.id }.distinct().size == columns.size) { "Duplicate column id." }
    require(selectedIndices.all { it in data.indices }) { "Initial selection out of bounds." }
    require(multiSelection || selectedIndices.size <= 1) { "Single selection allows at most one selected row." }
    require(multiSort || sorting.size <= 1) { "Single sort allows at most one active sort." }
    clampPage()
  }

  private fun clampPage() {
    val maxPage = (computePageCount(filteredRows.size) - 1).coerceAtLeast(0)
    pageIndex = pageIndex.coerceIn(0, maxPage)
  }

  private fun notifyMutation(resetPage: Boolean = false) {
    if (disposed) return
    if (resetPage) pageIndex = 0
    clampPage()
    onChangeCallback?.invoke(this)
  }

  override fun page(index: Int) {
    if (disposed) return
    pageIndex = index
    notifyMutation()
  }

  override fun resize(size: Int) {
    if (disposed) return
    require(size > 0) { "Page size must be positive." }
    pageSizeState = size
    notifyMutation(resetPage = true)
  }

  override fun sort(
    column: String,
    descending: Boolean,
  ) {
    if (disposed) return
    require(columns.any { it.id == column && it.sortable }) { "Column '$column' is not sortable." }
    val next = TableSort(column, descending)
    sorting = if (multiSort) sorting.filterNot { it.column == column } + next else listOf(next)
    notifyMutation()
  }

  override fun clearSort() {
    if (disposed) return
    sorting = emptyList()
    notifyMutation()
  }

  override fun filter(
    column: String,
    value: String,
  ) {
    if (disposed) return
    require(columns.any { it.id == column && it.filterable }) { "Column '$column' is not filterable." }
    filters = filters + (column to value)
    notifyMutation(resetPage = true)
  }

  override fun removeFilter(column: String) {
    if (disposed) return
    filters = filters - column
    notifyMutation(resetPage = true)
  }

  override fun clearFilters() {
    if (disposed) return
    filters = emptyMap()
    notifyMutation(resetPage = true)
  }

  override fun select(index: Int) {
    if (disposed) return
    require(index in data.indices) { "Row index $index out of range." }
    selectedIndices = if (multiSelection) selectedIndices + index else setOf(index)
    notifyMutation()
  }

  override fun deselect(index: Int) {
    if (disposed) return
    selectedIndices = selectedIndices - index
    notifyMutation()
  }

  override fun toggle(index: Int) {
    if (index in selectedIndices) deselect(index) else select(index)
  }

  override fun selectAll() {
    if (disposed) return
    val indices = filteredRows.map { it.index }
    selectedIndices = if (multiSelection) indices.toSet() else indices.take(1).toSet()
    notifyMutation()
  }

  override fun clearSelection() {
    if (disposed) return
    selectedIndices = emptySet()
    notifyMutation()
  }

  fun setData(items: List<T>) = replaceData(items)

  override fun replaceData(items: List<T>) {
    if (disposed) return
    data = items.toList()
    selectedIndices = emptySet()
    notifyMutation(resetPage = true)
  }

  override fun replaceColumns(columns: List<TableColumn<T>>) {
    if (disposed) return
    require(columns.map { it.id }.distinct().size == columns.size) { "Duplicate column id." }
    this.columns = columns.toList()
    sorting = sorting.filter { s -> columns.any { it.sortable && it.id == s.column } }
    filters = filters.filterKeys { id -> columns.any { it.filterable && it.id == id } }
    notifyMutation()
  }

  override fun click(index: Int) {
    if (disposed) return
    val row = data.getOrNull(index) ?: return
    onClickCallback?.invoke(row, index)
  }

  override fun destroy() {
    disposed = true
    onChangeCallback = null
    onClickCallback = null
    data = emptyList()
    columns = emptyList()
    selectedIndices = emptySet()
    sorting = emptyList()
    filters = emptyMap()
    pageIndex = 0
  }
}

class TanStackDataTableProvider(
  val config: TanStackTableConfig = TanStackTableConfig(),
) : DataTableProvider {
  val name: String = "tanstack"

  override fun <T> createTable(options: TableOptions<T>): TanStackDataTable<T> = TanStackDataTable(options, config)
}

fun createTanStackDataTableProvider(config: TanStackTableConfig = TanStackTableConfig()): TanStackDataTableProvider =
  TanStackDataTableProvider(config)

// ============================================================================
// 12-17. @molecule/app-drag-drop-dndkit + {angular,react,solid,svelte,vue}
// ============================================================================

data class DndKitConfig(
  val activationDelayMs: Long = 0L,
  val activationDistancePx: Double = 8.0,
  val cancelOnEscape: Boolean = true,
)

fun resolveSortableAxis(
  axis: SortAxis? = null,
  strategy: SortStrategy? = null,
): SortAxis {
  if (axis != null) return axis
  return when (strategy) {
    SortStrategy.Grid -> SortAxis.Both
    SortStrategy.Horizontal -> SortAxis.Horizontal
    SortStrategy.Vertical, null -> SortAxis.Vertical
  }
}

data class DndKitSortableDropResult<T>(
  val event: DragEventData?,
  val reordered: List<ReorderableItem<T>>?,
)

fun <T> sortableListDrop(
  items: List<ReorderableItem<T>>,
  sourceId: String?,
  targetIndex: Int,
  disabled: Boolean = false,
  canceled: Boolean = false,
): DndKitSortableDropResult<T> {
  if (sourceId == null) return DndKitSortableDropResult(event = null, reordered = null)
  val from = items.indexOfFirst { it.id == sourceId }
  val sourceItem = items.getOrNull(from)
  val overId = if (canceled) null else items.getOrNull(targetIndex)?.id
  val reason = if (canceled) DragReason.Cancel else DragReason.Drop
  val event = DragEventData(id = sourceId, data = sourceItem?.data, overId = overId, reason = reason)
  val moved =
    !disabled &&
      !canceled &&
      from >= 0 &&
      sourceItem != null &&
      !sourceItem.locked &&
      targetIndex in items.indices &&
      from != targetIndex
  val reordered =
    if (moved) {
      val mutable = items.toMutableList()
      val removed = mutable.removeAt(from)
      mutable.add(targetIndex, removed)
      mutable.toList()
    } else {
      null
    }
  return DndKitSortableDropResult(event = event, reordered = reordered)
}

class DndKitDragDropProvider(
  val config: DndKitConfig = DndKitConfig(),
  callbacks: DragCallbacks = DragCallbacks(),
) : DragDropProvider {
  val name: String = "dndkit"
  private val context = DragContext(callbacks)

  fun shouldActivate(
    distancePx: Double,
    elapsedMs: Long,
  ): Boolean =
    if (config.activationDelayMs > 0L) {
      elapsedMs >= config.activationDelayMs && distancePx <= config.activationDistancePx
    } else {
      distancePx >= config.activationDistancePx
    }

  fun cancelOnKey(key: String): Boolean {
    if (key == "Escape" && config.cancelOnEscape) {
      context.finish(DragReason.Cancel)
      return true
    }
    return false
  }

  fun move(overId: String?) = context.move(overId)

  fun finish(reason: DragReason = DragReason.Drop) = context.finish(reason)

  fun announcement(
    eventType: String,
    label: String,
    position: Int,
    total: Int,
    i18n: I18nProvider? = null,
  ): String {
    val values = mapOf("label" to label, "position" to position, "total" to total)
    return when (eventType) {
      "pickedUp" ->
        i18n?.t(
          "dragDrop.sortable.pickedUp",
          TranslateOptions(values = values, defaultValue = "Picked up {{label}}, position {{position}} of {{total}}."),
        ) ?: interpolateI18n("Picked up {{label}}, position {{position}} of {{total}}.", values)
      "movedOver" ->
        i18n?.t(
          "dragDrop.sortable.movedOver",
          TranslateOptions(values = values, defaultValue = "{{label}} is over position {{position}} of {{total}}."),
        ) ?: interpolateI18n("{{label}} is over position {{position}} of {{total}}.", values)
      "cancelled" ->
        i18n?.t(
          "dragDrop.sortable.cancelled",
          TranslateOptions(
            values = values,
            defaultValue = "Reordering cancelled. {{label}} is back at position {{position}} of {{total}}.",
          ),
        ) ?: interpolateI18n("Reordering cancelled. {{label}} is back at position {{position}} of {{total}}.", values)
      else ->
        i18n?.t(
          "dragDrop.sortable.dropped",
          TranslateOptions(values = values, defaultValue = "Dropped {{label}} at position {{position}} of {{total}}."),
        ) ?: interpolateI18n("Dropped {{label}} at position {{position}} of {{total}}.", values)
    }
  }

  override fun <T> createSortable(
    items: List<ReorderableItem<T>>,
    axis: SortAxis,
    strategy: SortStrategy,
    handle: Boolean,
    disabled: Boolean,
    onReorder: (List<ReorderableItem<T>>) -> Unit,
  ): SortableList<T> {
    val resolvedAxis =
      if (strategy == SortStrategy.Grid && axis == SortAxis.Vertical) {
        SortAxis.Both
      } else if (strategy == SortStrategy.Horizontal && axis == SortAxis.Vertical) {
        SortAxis.Horizontal
      } else {
        resolveSortableAxis(axis, strategy)
      }
    return context.createSortable(
      items = items,
      axis = resolvedAxis,
      strategy = strategy,
      handle = handle,
      disabled = disabled,
      onReorder = onReorder,
    )
  }

  override fun createDraggable(
    id: String,
    data: Any?,
    disabled: Boolean,
  ): DragSource = context.createDraggable(id, data, disabled)

  override fun createDroppable(
    id: String,
    accept: Set<String>?,
    disabled: Boolean,
    onDrop: (Any?, String) -> Unit,
  ): DropZone = context.createDroppable(id, accept, disabled, onDrop)

  fun close() = context.close()
}

fun createDndKitProvider(
  config: DndKitConfig = DndKitConfig(),
  callbacks: DragCallbacks = DragCallbacks(),
): DndKitDragDropProvider = DndKitDragDropProvider(config, callbacks)

enum class DndKitFramework(
  val packageName: String,
) {
  Angular("@molecule/app-drag-drop-dndkit-angular"),
  React("@molecule/app-drag-drop-dndkit-react"),
  Solid("@molecule/app-drag-drop-dndkit-solid"),
  Svelte("@molecule/app-drag-drop-dndkit-svelte"),
  Vue("@molecule/app-drag-drop-dndkit-vue"),
}

data class DndKitSortableItemState(
  val id: String,
  val disabled: Boolean,
  val dragging: Boolean,
  val over: Boolean,
  val handleEnabled: Boolean,
  val framework: DndKitFramework,
)

class DndKitFrameworkSortableContext<T>(
  val framework: DndKitFramework,
  items: List<ReorderableItem<T>>,
  val axis: SortAxis,
  val strategy: SortStrategy,
  val handle: Boolean,
  var disabled: Boolean,
  private val onDragStart: (DragEventData) -> Unit = {},
  private val onDragOver: (DragEventData) -> Unit = {},
  private val onDragEnd: (DragEventData) -> Unit = {},
  private val onReorder: (List<ReorderableItem<T>>) -> Unit,
) {
  var items: List<ReorderableItem<T>> = items.toList()
    private set
  var activeId: String? = null
    private set
  var overId: String? = null
    private set

  fun isItemDisabled(
    id: String,
    itemDisabled: Boolean = false,
  ): Boolean {
    val locked = items.firstOrNull { it.id == id }?.locked == true
    return disabled || itemDisabled || locked
  }

  fun startDrag(
    id: String,
    itemDisabled: Boolean = false,
  ): Boolean {
    if (isItemDisabled(id, itemDisabled)) return false
    val item = items.firstOrNull { it.id == id } ?: return false
    activeId = id
    overId = null
    onDragStart(DragEventData(id = id, data = item.data))
    return true
  }

  fun dragOver(targetId: String?) {
    val active = activeId ?: return
    if (targetId == null || targetId == active) {
      overId = null
      return
    }
    overId = targetId
    val item = items.firstOrNull { it.id == active }
    onDragOver(DragEventData(id = active, data = item?.data, overId = targetId))
  }

  fun endDrag(
    targetIndex: Int,
    canceled: Boolean = false,
  ): DndKitSortableDropResult<T> {
    val active = activeId
    activeId = null
    overId = null
    val result = sortableListDrop(items, active, targetIndex, disabled = disabled, canceled = canceled)
    // Shared conformance invariant: onDragEnd ALWAYS fires BEFORE onReorder.
    result.event?.let { onDragEnd(it) }
    val next = result.reordered
    if (next != null) {
      items = next
      onReorder(next)
    }
    return result
  }
}

class DndKitFrameworkAdapter(
  val framework: DndKitFramework,
  val provider: DndKitDragDropProvider = DndKitDragDropProvider(),
) {
  val packageName: String
    get() = framework.packageName
  private val contextStack = mutableListOf<DndKitFrameworkSortableContext<*>>()

  fun <T> mountSortableList(
    items: List<ReorderableItem<T>>,
    axis: SortAxis? = null,
    strategy: SortStrategy = SortStrategy.Vertical,
    handle: Boolean = true,
    disabled: Boolean = false,
    onDragStart: (DragEventData) -> Unit = {},
    onDragOver: (DragEventData) -> Unit = {},
    onDragEnd: (DragEventData) -> Unit = {},
    onReorder: (List<ReorderableItem<T>>) -> Unit,
  ): DndKitFrameworkSortableContext<T> {
    val ctx =
      DndKitFrameworkSortableContext(
        framework = framework,
        items = items,
        axis = resolveSortableAxis(axis, strategy),
        strategy = strategy,
        handle = handle,
        disabled = disabled,
        onDragStart = onDragStart,
        onDragOver = onDragOver,
        onDragEnd = onDragEnd,
        onReorder = onReorder,
      )
    contextStack += ctx
    return ctx
  }

  fun unmountSortableList(context: DndKitFrameworkSortableContext<*>) {
    contextStack.remove(context)
  }

  fun <T, R> withSortableList(
    items: List<ReorderableItem<T>>,
    axis: SortAxis? = null,
    strategy: SortStrategy = SortStrategy.Vertical,
    handle: Boolean = true,
    disabled: Boolean = false,
    onDragStart: (DragEventData) -> Unit = {},
    onDragOver: (DragEventData) -> Unit = {},
    onDragEnd: (DragEventData) -> Unit = {},
    onReorder: (List<ReorderableItem<T>>) -> Unit,
    block: (DndKitFrameworkSortableContext<T>) -> R,
  ): R {
    val ctx =
      mountSortableList(
        items = items,
        axis = axis,
        strategy = strategy,
        handle = handle,
        disabled = disabled,
        onDragStart = onDragStart,
        onDragOver = onDragOver,
        onDragEnd = onDragEnd,
        onReorder = onReorder,
      )
    return try {
      block(ctx)
    } finally {
      unmountSortableList(ctx)
    }
  }

  fun useSortableItem(
    id: String,
    disabled: Boolean = false,
  ): DndKitSortableItemState {
    val current =
      contextStack.lastOrNull()
        ?: throw IllegalStateException(
          "useSortableItem (${framework.packageName}) must be used inside a SortableList context.",
        )
    return DndKitSortableItemState(
      id = id,
      disabled = current.isItemDisabled(id, itemDisabled = disabled),
      dragging = current.activeId == id,
      over = current.overId == id,
      handleEnabled = current.handle,
      framework = framework,
    )
  }
}

fun createDndKitAngularAdapter(provider: DndKitDragDropProvider = DndKitDragDropProvider()): DndKitFrameworkAdapter =
  DndKitFrameworkAdapter(DndKitFramework.Angular, provider)

fun createDndKitReactAdapter(provider: DndKitDragDropProvider = DndKitDragDropProvider()): DndKitFrameworkAdapter =
  DndKitFrameworkAdapter(DndKitFramework.React, provider)

fun createDndKitSolidAdapter(provider: DndKitDragDropProvider = DndKitDragDropProvider()): DndKitFrameworkAdapter =
  DndKitFrameworkAdapter(DndKitFramework.Solid, provider)

fun createDndKitSvelteAdapter(provider: DndKitDragDropProvider = DndKitDragDropProvider()): DndKitFrameworkAdapter =
  DndKitFrameworkAdapter(DndKitFramework.Svelte, provider)

fun createDndKitVueAdapter(provider: DndKitDragDropProvider = DndKitDragDropProvider()): DndKitFrameworkAdapter =
  DndKitFrameworkAdapter(DndKitFramework.Vue, provider)

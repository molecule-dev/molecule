package dev.molecule

import io.ktor.client.HttpClient
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import io.ktor.websocket.send
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.time.Duration
import kotlin.time.TimeSource

/** Coalesces concurrent calls. Invalidating while a request runs cannot restore an expired entry. */
class QueryCache<K : Any, V : Any>(
  private val scope: CoroutineScope,
  private val ttl: Duration,
) {
  private val lock = Mutex()
  private val entries = mutableMapOf<K, Pair<TimeSource.Monotonic.ValueTimeMark, V>>()
  private val active = mutableMapOf<K, Deferred<V>>()

  suspend fun invalidate(key: K) {
    lock.withLock {
      entries.remove(key)
      active.remove(key)
    }
  }

  suspend fun query(
    key: K,
    load: suspend () -> V,
  ): V {
    val pending =
      lock.withLock {
        entries[key]?.let { (time, value) -> if (time.elapsedNow() < ttl) return value }
        active.getOrPut(key) { scope.async { load() } }
      }
    try {
      val result = pending.await()
      lock.withLock {
        if (active[key] === pending) {
          entries[key] = TimeSource.Monotonic.markNow() to result
          active.remove(key)
        }
      }
      return result
    } finally {
      lock.withLock {
        if (pending.isCompleted && active[key] === pending) active.remove(key)
      }
    }
  }
}

typealias Rule = (String) -> String?

object Rules {
  val required: Rule = { if (it.isBlank()) "validation.required" else null }
  val email: Rule = { if (Regex("[^@\\s]+@[^@\\s]+\\.[^@\\s]+").matches(it)) null else "validation.email" }

  fun minimum(length: Int): Rule = { if (it.length < length) "validation.tooShort" else null }
}

class Form(
  private val initial: Map<String, String>,
  private val rules: Map<String, List<Rule>>,
) {
  private val fields = MutableStateFlow(initial.toMap())
  val values: StateFlow<Map<String, String>> = fields
  private val touched = MutableStateFlow(setOf<String>())
  val dirty get() = fields.value != initial

  fun edit(
    name: String,
    value: String,
  ) {
    require(name in initial)
    fields.update { it + (name to value) }
    touched.update { it + name }
  }

  fun errors(all: Boolean = false): Map<String, String> =
    rules
      .mapNotNull { (name, validators) ->
        if (!all && name !in touched.value) return@mapNotNull null
        validators.firstNotNullOfOrNull { it(fields.value.getValue(name)) }?.let { name to it }
      }.toMap()

  fun reset() {
    fields.value = initial.toMap()
    touched.value = emptySet()
  }
}

data class Notice(
  val id: String,
  val text: String,
  val read: Boolean = false,
)

class NotificationCenter {
  private val records = MutableStateFlow(listOf<Notice>())
  val notices: StateFlow<List<Notice>> = records
  val unread get() = records.value.count { !it.read }

  fun publish(notice: Notice) = records.update { listOf(notice) + it.filterNot { old -> old.id == notice.id } }

  fun read(id: String) = records.update { list -> list.map { if (it.id == id) it.copy(read = true) else it } }

  fun dismiss(id: String) = records.update { list -> list.filterNot { it.id == id } }
}

class FeatureFlags(
  private val defaults: Map<String, Boolean>,
  private val storage: Storage,
) {
  fun enabled(key: String) = storage.get("flag.$key")?.toBooleanStrictOrNull() ?: defaults[key] ?: false

  fun override(
    key: String,
    enabled: Boolean?,
  ) {
    if (enabled == null) storage.remove("flag.$key") else storage.put("flag.$key", enabled.toString())
  }
}

data class Event(
  val category: String,
  val name: String,
  val attributes: Map<String, String>,
)

fun interface EventSink {
  fun record(event: Event)
}

class Telemetry(
  private val sink: EventSink,
  private val allowed: Set<String>,
) {
  fun log(
    level: String,
    message: String,
  ) = sink.record(Event("log", message, mapOf("level" to level)))

  fun track(
    name: String,
    attributes: Map<String, String>,
  ) = sink.record(Event("analytics", name, attributes.filterKeys { it in allowed }))

  fun report(error: Throwable) = sink.record(Event("error", error::class.simpleName ?: "Exception", emptyMap()))
}

class RealtimeClient(
  private val client: HttpClient,
) {
  fun messages(
    endpoint: String,
    outbound: Flow<String>,
  ): Flow<String> =
    channelFlow {
      client.webSocket(endpoint) {
        coroutineScope {
          val writer = launch { outbound.collect { send(it) } }
          try {
            for (frame in incoming) if (frame is Frame.Text) this@channelFlow.send(frame.readText())
          } finally {
            writer.cancel()
          }
        }
      }
    }
}

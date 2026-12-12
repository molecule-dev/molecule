package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.TimeSource

private fun canonicalPart(part: JsonElement): JsonElement =
  when (part) {
    is JsonPrimitive -> part
    is JsonArray -> JsonArray(part.map { canonicalPart(it) })
    is JsonObject -> JsonObject(part.keys.sorted().associateWith { canonicalPart(part.getValue(it)) })
  }

class QueryKey<T>(
  parts: List<JsonElement>,
) {
  val parts = parts.map { canonicalPart(it) }
  val hash = JsonArray(this.parts).toString()
  constructor(vararg segments: String) : this(segments.map { JsonPrimitive(it) })

  fun startsWith(prefix: QueryKey<*>) = parts.take(prefix.parts.size) == prefix.parts
}

enum class QueryStatus { Idle, Loading, Success, Error }

data class QueryState<T>(
  val data: T? = null,
  val status: QueryStatus = QueryStatus.Idle,
  val error: Throwable? = null,
  val fetching: Boolean = false,
  val updatedAt: Long? = null,
  val isPreviousData: Boolean = false,
)

data class QueryOptions<T>(
  val key: QueryKey<T>,
  val staleMs: Long? = null,
  val gcMs: Long? = null,
  val normalize: ((T) -> T)? = null,
  val enabled: Boolean = true,
  val principal: String? = null,
  val keepPreviousData: Boolean = false,
  val staleTime: Long? = null,
  val gcTime: Long? = null,
  val load: suspend () -> T,
) {
  val effectiveStaleMs: Long? get() = staleMs ?: staleTime
  val effectiveGcMs: Long? get() = gcMs ?: gcTime
}

data class QueryConfig(
  val staleMs: Long = 300000,
  val gcMs: Long = 1800000,
  val staleTime: Long? = null,
  val gcTime: Long? = null,
) {
  val effectiveStaleMs: Long get() = if (staleMs != 300000L || staleTime == null) staleMs else staleTime
  val effectiveGcMs: Long get() = if (gcMs != 1800000L || gcTime == null) gcMs else gcTime
}

interface QueryClient {
  fun <T> state(key: QueryKey<T>): QueryState<T>

  fun <T> get(key: QueryKey<T>) = state(key).data

  suspend fun <T> fetch(options: QueryOptions<T>): T

  fun <T> prefetch(options: QueryOptions<T>)

  fun <T> set(
    key: QueryKey<T>,
    value: T,
  )

  fun invalidate(prefix: QueryKey<*>)

  fun <T> subscribe(
    options: QueryOptions<T>,
    listener: (QueryState<T>) -> Unit,
  ): () -> Unit

  fun clear()
}

interface QueryProvider {
  val name: String

  fun createClient(
    scope: CoroutineScope,
    config: QueryConfig = QueryConfig(),
  ): QueryClient
}

object MemoryQueries : QueryProvider {
  override val name = "memory"

  override fun createClient(
    scope: CoroutineScope,
    config: QueryConfig,
  ) = MemoryQueryClient(scope, config)
}

/** A client and its observers share one UI dispatcher. Use one result type per document key. */
class MemoryQueryClient(
  private val scope: CoroutineScope,
  private val config: QueryConfig = QueryConfig(),
  private val now: () -> Long = monotonicClock(),
) : QueryClient {
  private class Request<T> {
    val result = CompletableDeferred<T>()
    lateinit var job: Job
    var demands = 0
  }

  private class Entry<T>(
    val key: QueryKey<T>,
    val gcMs: Long,
  ) {
    var state = QueryState<T>()
    var stale = true
    var active: Request<T>? = null
    var timer: Job? = null
    var normalize: ((T) -> T)? = null
    val listeners = mutableSetOf<(QueryState<T>) -> Unit>()

    fun emit(value: QueryState<T>) {
      state = value
      listeners.toList().forEach { it(value) }
    }
  }

  private val entries = mutableMapOf<String, Entry<*>>()
  private val detached = mutableSetOf<Job>()
  private val lastByPrincipal = mutableMapOf<String, Pair<String, Any?>>()

  @Suppress("UNCHECKED_CAST")
  private fun <T> lookup(key: QueryKey<T>) = entries[key.hash] as Entry<T>?

  private fun <T> entry(
    key: QueryKey<T>,
    gc: Long? = null,
  ) = lookup(key) ?: Entry(key, gc ?: config.effectiveGcMs).also { entries[key.hash] = it }

  private fun <T> configure(options: QueryOptions<T>): Entry<T> {
    if (options.keepPreviousData) {
      require(!options.principal.isNullOrBlank()) { "keepPreviousData requires a non-blank principal" }
    }
    val item = entry(options.key, options.effectiveGcMs)
    options.normalize?.let { normalize ->
      item.normalize = normalize
      item.state.data?.let { previous ->
        val value = normalize(previous)
        if (value !== previous) item.emit(item.state.copy(data = value))
      }
    }
    if (options.keepPreviousData && item.state.updatedAt == null && item.state.data == null) {
      val principal = options.principal
      if (principal != null) {
        val prev = lastByPrincipal[principal]
        if (prev != null && prev.first != options.key.hash) {
          @Suppress("UNCHECKED_CAST")
          val prevData = prev.second as? T
          if (prevData != null) {
            item.state = item.state.copy(data = prevData, isPreviousData = true)
          }
        }
      }
    }
    return item
  }

  private fun collect(item: Entry<*>) {
    item.timer?.cancel()
    if (item.listeners.isNotEmpty() || entries[item.key.hash] !== item) return
    item.timer =
      scope.launch {
        delay(item.gcMs)
        if (item.listeners.isEmpty() && item.active == null && entries[item.key.hash] === item) entries.remove(item.key.hash)
      }
  }

  private fun <T> start(
    item: Entry<T>,
    options: QueryOptions<T>,
    demand: Boolean,
  ): Request<T> {
    item.active?.let {
      if (demand) it.demands++
      return it
    }
    val request = Request<T>()
    if (demand) request.demands++
    item.active = request
    request.job =
      scope.launch(start = CoroutineStart.LAZY) {
        try {
          val value = options.load()
          val data = item.normalize?.invoke(value) ?: value
          if (item.active === request) {
            item.active = null
            item.stale = false
            options.principal?.let { p -> lastByPrincipal[p] = options.key.hash to data }
            item.emit(QueryState(data, QueryStatus.Success, updatedAt = now(), isPreviousData = false))
            collect(item)
          }
          request.result.complete(data)
        } catch (error: Throwable) {
          if (item.active === request) {
            item.active = null
            val clearedData = if (item.state.isPreviousData) null else item.state.data
            item.emit(
              item.state.copy(data = clearedData, fetching = false, error = error, status = QueryStatus.Error, isPreviousData = false),
            )
            collect(item)
          }
          request.result.completeExceptionally(error)
        }
      }
    request.job.invokeOnCompletion { cause ->
      detached.remove(request.job)
      if (cause != null) request.result.completeExceptionally(cause)
    }
    item.emit(item.state.copy(fetching = true, status = if (item.state.updatedAt == null) QueryStatus.Loading else item.state.status))
    request.job.start()
    return request
  }

  private fun <T> fresh(
    item: Entry<T>,
    options: QueryOptions<T>,
  ): Boolean {
    val time = item.state.updatedAt ?: return false
    return !item.stale && now() - time < (options.effectiveStaleMs ?: config.effectiveStaleMs)
  }

  override fun <T> state(key: QueryKey<T>) = lookup(key)?.state ?: QueryState()

  override suspend fun <T> fetch(options: QueryOptions<T>): T {
    val item = configure(options)
    @Suppress("UNCHECKED_CAST")
    if (fresh(item, options)) return item.state.data as T
    val request = start(item, options, true)
    try {
      return request.result.await()
    } finally {
      request.demands--
    }
  }

  override fun <T> prefetch(options: QueryOptions<T>) {
    val item = configure(options)
    if (!fresh(item, options)) start(item, options, false)
  }

  override fun <T> set(
    key: QueryKey<T>,
    value: T,
  ) {
    val item = entry(key)
    val data = item.normalize?.invoke(value) ?: value
    val old = item.active
    item.active = null
    item.stale = false
    if (old != null) {
      if (old.demands == 0) old.job.cancel() else detached.add(old.job)
    }
    item.emit(QueryState(data, QueryStatus.Success, updatedAt = now()))
    collect(item)
  }

  override fun invalidate(prefix: QueryKey<*>) {
    entries.values.filter { it.key.startsWith(prefix) }.forEach { it.stale = true }
  }

  override fun <T> subscribe(
    options: QueryOptions<T>,
    listener: (QueryState<T>) -> Unit,
  ): () -> Unit {
    val item = configure(options)
    item.timer?.cancel()
    item.listeners.add(listener)
    listener(item.state)
    if (options.enabled && !fresh(item, options)) start(item, options, false)
    return {
      if (item.listeners.remove(listener) && item.listeners.isEmpty()) {
        val active = item.active
        if (active != null && active.demands == 0) {
          item.active = null
          item.state = if (item.state.updatedAt == null) QueryState() else item.state.copy(fetching = false)
          active.job.cancel()
        }
        collect(item)
      }
    }
  }

  override fun clear() {
    val all = entries.values.toList()
    entries.clear()
    for (item in all) {
      val active = item.active
      item.active = null
      item.timer?.cancel()
      active?.job?.cancel()
    }
    detached.toList().forEach { it.cancel() }
    detached.clear()
  }
}

private fun monotonicClock(): () -> Long {
  val start = TimeSource.Monotonic.markNow()
  return { start.elapsedNow().inWholeMilliseconds }
}

fun shouldPrefetch(
  saveData: Boolean,
  effectiveType: String?,
) = !saveData && effectiveType != "2g" && effectiveType?.endsWith("-2g") != true

fun whenIdle(
  scope: CoroutineScope,
  timeoutMs: Long = 2_000L,
  delayMs: Long = 0L,
  fn: () -> Unit,
): () -> Unit {
  val effectiveDelay = delayMs.coerceIn(0L, timeoutMs.coerceAtLeast(0L))
  val job =
    scope.launch {
      if (effectiveDelay > 0L) delay(effectiveDelay)
      fn()
    }
  return { job.cancel() }
}

private val queryClientSingletonKey = Key<QueryClient>("query-client-singleton")
private val queryClientConfigKey = Key<QueryConfig>("query-client-config")

fun Registry.setQueryProvider(provider: QueryProvider) {
  bond(Services.query, provider)
  resetQueryClient()
}

fun Registry.hasQueryProvider(): Boolean = isBonded(Services.query)

fun Registry.getQueryProvider(): QueryProvider = getProvider(Services.query)

fun Registry.configureQueryClient(config: QueryConfig) {
  bond(queryClientConfigKey, config)
  resetQueryClient()
}

fun Registry.getQueryClient(scope: CoroutineScope): QueryClient =
  get(queryClientSingletonKey)
    ?: getQueryProvider()
      .createClient(scope, get(queryClientConfigKey) ?: QueryConfig())
      .also { bond(queryClientSingletonKey, it) }

fun Registry.resetQueryClient() {
  get(queryClientSingletonKey)?.clear()
  unbond(queryClientSingletonKey)
}

fun <T> Registry.prefetchQuery(
  scope: CoroutineScope,
  options: QueryOptions<T>,
  saveData: Boolean = false,
  effectiveType: String? = null,
): Boolean {
  if (!shouldPrefetch(saveData, effectiveType)) return false
  getQueryClient(scope).prefetch(options)
  return true
}

package dev.molecule

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.roundToInt

// ============================================================================
// 41. @molecule/app-state-jotai
// ============================================================================

private var nextJotaiAtomId: Long = 0L

class JotaiStoreContainer {
  private val values = mutableMapOf<Long, Any?>()
  private val listeners = mutableMapOf<Long, MutableSet<(Any?) -> Unit>>()

  @Suppress("UNCHECKED_CAST")
  fun <T> read(atom: JotaiAtom<T>): T =
    if (atom.id in values) {
      values[atom.id] as T
    } else {
      atom.value
    }

  fun <T> write(
    atom: JotaiAtom<T>,
    next: T,
  ) {
    val prev = read(atom)
    values[atom.id] = next
    atom.set(next)
    if (prev != next) {
      listeners[atom.id]?.toList()?.forEach { it(next) }
    }
  }

  fun <T> subscribe(
    atom: JotaiAtom<T>,
    listener: (T) -> Unit,
  ): () -> Unit {
    val set = listeners.getOrPut(atom.id) { mutableSetOf() }

    @Suppress("UNCHECKED_CAST")
    val wrapper: (Any?) -> Unit = { raw -> listener(raw as T) }
    set += wrapper
    return { set.remove(wrapper) }
  }
}

open class JotaiAtom<T>(
  initialValue: T,
) {
  val id: Long = ++nextJotaiAtomId
  private val flow = MutableStateFlow(initialValue)
  private val listeners = mutableSetOf<(T) -> Unit>()

  open var value: T
    get() = flow.value
    set(next) {
      set(next)
    }

  open fun get(): T = flow.value

  open fun set(next: T) {
    val previous = flow.value
    if (previous == next) return
    flow.value = next
    listeners.toList().forEach { it(next) }
  }

  fun update(transform: (T) -> T) {
    set(transform(get()))
  }

  fun subscribe(listener: (T) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  @Composable
  fun observe(): T = flow.collectAsState().value

  fun clearListeners() {
    listeners.clear()
  }
}

class JotaiDerivedAtom<T>(
  dependencies: List<JotaiAtom<*>>,
  private val readFn: () -> T,
) {
  private val listeners = mutableSetOf<(T) -> Unit>()
  private var cached: T = readFn()
  private val depUnsubs: List<() -> Unit> =
    dependencies.map { dep ->
      dep.subscribe {
        recompute()
      }
    }

  fun get(): T {
    val latest = readFn()
    cached = latest
    return latest
  }

  private fun recompute() {
    val next = readFn()
    if (next != cached) {
      cached = next
      listeners.toList().forEach { it(next) }
    }
  }

  fun subscribe(listener: (T) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  fun destroy() {
    depUnsubs.forEach { it() }
    listeners.clear()
  }
}

class JotaiWritableAtom<T, U>(
  dependencies: List<JotaiAtom<*>>,
  readFn: () -> T,
  private val writeFn: (U) -> Unit,
) {
  private val derived = JotaiDerivedAtom(dependencies, readFn)

  fun get(): T = derived.get()

  fun write(update: U) {
    writeFn(update)
  }

  fun subscribe(listener: (T) -> Unit): () -> Unit = derived.subscribe(listener)

  fun destroy() = derived.destroy()
}

class JotaiAsyncAtom<T>(
  private val load: suspend () -> T,
) {
  private val listeners = mutableSetOf<(AsyncState<T?>) -> Unit>()
  var state: AsyncState<T?> = AsyncState(data = null, loading = false, error = null)
    private set

  private fun emit(next: AsyncState<T?>) {
    state = next
    listeners.toList().forEach { it(next) }
  }

  suspend fun resolve(): T {
    emit(state.copy(loading = true, error = null))
    return try {
      val value = load()
      emit(AsyncState(data = value, loading = false, error = null))
      value
    } catch (c: CancellationException) {
      throw c
    } catch (t: Throwable) {
      emit(state.copy(loading = false, error = t))
      throw t
    }
  }

  fun subscribe(listener: (AsyncState<T?>) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }
}

private fun <T> loadPersistentAtomInitial(
  key: String,
  fallback: T,
  storage: Storage,
  decode: (String) -> T,
  onError: (Throwable) -> Unit,
): T {
  return try {
    val raw = storage.get(key) ?: return fallback
    decode(raw)
  } catch (t: Throwable) {
    onError(t)
    fallback
  }
}

class JotaiPersistentAtom<T>(
  val key: String,
  initialValue: T,
  private val storage: Storage,
  private val encode: (T) -> String,
  decode: (String) -> T,
  private val onError: (Throwable) -> Unit = {},
) : JotaiAtom<T>(loadPersistentAtomInitial(key, initialValue, storage, decode, onError)) {
  override fun set(next: T) {
    super.set(next)
    try {
      storage.put(key, encode(next))
    } catch (t: Throwable) {
      onError(t)
    }
  }
}

class JotaiAtomFamily<P, T>(
  private val factory: (P) -> JotaiAtom<T>,
) {
  private val cache = linkedMapOf<P, JotaiAtom<T>>()

  val size: Int
    get() = cache.size

  operator fun invoke(param: P): JotaiAtom<T> = cache.getOrPut(param) { factory(param) }

  fun remove(param: P): Boolean = cache.remove(param) != null

  fun clear() = cache.clear()
}

fun <T> combineJotaiAtoms(atoms: Map<String, JotaiAtom<T>>): JotaiDerivedAtom<Map<String, T>> {
  val snapshot = atoms.toMap()
  return JotaiDerivedAtom(
    dependencies = snapshot.values.toList(),
    readFn = { snapshot.mapValues { (_, atom) -> atom.get() } },
  )
}

data class JotaiStoreConfig<T>(
  val initial: T,
  val middleware: List<StoreMiddleware<T>> = emptyList(),
  val merge: ((current: T, patch: T) -> T)? = null,
)

class JotaiStateProvider(
  val container: JotaiStoreContainer = JotaiStoreContainer(),
) : StateProvider {
  val name: String = "jotai"

  override fun <T> createStore(initial: T): MoleculeState<T> = createStore(JotaiStoreConfig(initial = initial))

  fun <T> createStore(config: JotaiStoreConfig<T>): MoleculeState<T> {
    val atom = JotaiAtom(config.initial)
    container.write(atom, config.initial)
    val baseAssign: StoreSetter<T> = { rawNext ->
      val merged = config.merge?.invoke(atom.get(), rawNext) ?: rawNext
      container.write(atom, merged)
    }
    val dispatch = config.middleware.foldRight(baseAssign) { layer, next -> layer(next) { atom.get() } }

    return object : MoleculeState<T> {
      override var value: T
        get() = atom.get()
        set(next) {
          dispatch(next)
        }

      @Composable
      override fun observe(): T = atom.observe()

      override fun subscribe(listener: (current: T, previous: T) -> Unit): () -> Unit =
        // Jotai invariant: Jotai does not retain prevState, so listeners receive (state, state).
        atom.subscribe { next -> listener(next, next) }

      override fun destroy() {
        atom.clearListeners()
      }
    }
  }

  fun <T> createAtom(initial: T): JotaiAtom<T> = JotaiAtom(initial)

  fun <T> createDerivedAtom(
    dependencies: List<JotaiAtom<*>>,
    read: () -> T,
  ): JotaiDerivedAtom<T> = JotaiDerivedAtom(dependencies, read)

  fun <T, U> createWritableAtom(
    dependencies: List<JotaiAtom<*>>,
    read: () -> T,
    write: (U) -> Unit,
  ): JotaiWritableAtom<T, U> = JotaiWritableAtom(dependencies, read, write)

  fun <T> createPersistentAtom(
    key: String,
    initial: T,
    storage: Storage,
    encode: (T) -> String,
    decode: (String) -> T,
    onError: (Throwable) -> Unit = {},
  ): JotaiPersistentAtom<T> = JotaiPersistentAtom(key, initial, storage, encode, decode, onError)

  fun <P, T> createAtomFamily(factory: (P) -> JotaiAtom<T>): JotaiAtomFamily<P, T> = JotaiAtomFamily(factory)
}

fun createJotaiStateProvider(container: JotaiStoreContainer = JotaiStoreContainer()): JotaiStateProvider = JotaiStateProvider(container)

// ============================================================================
// 42. @molecule/app-state-redux
// ============================================================================

data class ReduxAction(
  val type: String,
  val payload: Any? = null,
)

class ReduxSlice<T>(
  val name: String,
  val initialState: T,
  private val reducers: Map<String, (state: T, payload: Any?) -> T>,
) {
  fun actionType(reducerName: String): String = "$name/$reducerName"

  fun action(
    reducerName: String,
    payload: Any? = null,
  ): ReduxAction = ReduxAction(type = actionType(reducerName), payload = payload)

  fun reduce(
    state: T,
    action: ReduxAction,
  ): T {
    val prefix = "$name/"
    val key =
      if (action.type.startsWith(prefix)) {
        action.type.removePrefix(prefix)
      } else {
        action.type
      }
    val reducer = reducers[key] ?: return state
    return reducer(state, action.payload)
  }
}

enum class ReduxAsyncStatus { Pending, Fulfilled, Rejected }

data class ReduxAsyncActionEvent<R>(
  val type: String,
  val status: ReduxAsyncStatus,
  val payload: R? = null,
  val error: Throwable? = null,
  val aborted: Boolean = false,
)

class ReduxAsyncAction<Arg, R>(
  val typePrefix: String,
  private val payloadCreator: suspend (arg: Arg, isAborted: () -> Boolean) -> R,
) {
  val pendingType: String = "$typePrefix/pending"
  val fulfilledType: String = "$typePrefix/fulfilled"
  val rejectedType: String = "$typePrefix/rejected"

  suspend fun execute(
    arg: Arg,
    isAborted: () -> Boolean = { false },
    dispatch: (ReduxAsyncActionEvent<R>) -> Unit = {},
  ): ReduxAsyncActionEvent<R> {
    dispatch(ReduxAsyncActionEvent(type = pendingType, status = ReduxAsyncStatus.Pending))
    if (isAborted()) {
      val abortedEvent =
        ReduxAsyncActionEvent<R>(
          type = rejectedType,
          status = ReduxAsyncStatus.Rejected,
          error = CancellationException("Action '$typePrefix' aborted"),
          aborted = true,
        )
      dispatch(abortedEvent)
      return abortedEvent
    }
    return try {
      val result = payloadCreator(arg, isAborted)
      if (isAborted()) {
        val abortedEvent =
          ReduxAsyncActionEvent<R>(
            type = rejectedType,
            status = ReduxAsyncStatus.Rejected,
            error = CancellationException("Action '$typePrefix' aborted"),
            aborted = true,
          )
        dispatch(abortedEvent)
        abortedEvent
      } else {
        val okEvent = ReduxAsyncActionEvent(type = fulfilledType, status = ReduxAsyncStatus.Fulfilled, payload = result)
        dispatch(okEvent)
        okEvent
      }
    } catch (c: CancellationException) {
      val abortedEvent =
        ReduxAsyncActionEvent<R>(
          type = rejectedType,
          status = ReduxAsyncStatus.Rejected,
          error = c,
          aborted = true,
        )
      dispatch(abortedEvent)
      abortedEvent
    } catch (t: Throwable) {
      val errEvent =
        ReduxAsyncActionEvent<R>(
          type = rejectedType,
          status = ReduxAsyncStatus.Rejected,
          error = t,
          aborted = isAborted(),
        )
      dispatch(errEvent)
      errEvent
    }
  }
}

private fun shallowEquals(
  a: Any?,
  b: Any?,
): Boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (a is Map<*, *> && b is Map<*, *>) {
    if (a.size != b.size) return false
    return a.all { (k, v) -> k in b && b[k] == v }
  }
  if (a is List<*> && b is List<*>) {
    if (a.size != b.size) return false
    return a.indices.all { i -> a[i] == b[i] }
  }
  return a == b
}

class ReduxSelector<S, R>(
  private val selector: (S) -> R,
) {
  private var hasCache: Boolean = false
  private var lastInput: S? = null
  private var lastOutput: R? = null
  var recomputeCount: Int = 0
    private set

  @Suppress("UNCHECKED_CAST")
  operator fun invoke(state: S): R {
    if (hasCache && shallowEquals(lastInput, state)) {
      return lastOutput as R
    }
    val next = selector(state)
    lastInput = state
    lastOutput = next
    hasCache = true
    recomputeCount += 1
    return next
  }

  fun reset() {
    hasCache = false
    lastInput = null
    lastOutput = null
  }
}

data class ReduxStoreConfig<T>(
  val initial: T,
  val name: String = "molecule",
  val devTools: Boolean = false,
  val preloadedState: T? = null,
  val middleware: List<StoreMiddleware<T>> = emptyList(),
  val reducer: ((T, ReduxAction) -> T)? = null,
)

class ReduxStore<T>(
  val config: ReduxStoreConfig<T>,
) : MoleculeState<T> {
  private val initialState: T = config.initial
  private val flow = MutableStateFlow(config.preloadedState ?: config.initial)
  private val listeners = mutableSetOf<(T, T) -> Unit>()
  private var currentReducer: (T, ReduxAction) -> T = { state, action ->
    if (action.type == "${config.name}/set") {
      @Suppress("UNCHECKED_CAST")
      action.payload as T
    } else {
      config.reducer?.invoke(state, action) ?: state
    }
  }
  private var destroyed: Boolean = false

  private val baseAssign: StoreSetter<T> = { next ->
    dispatch(ReduxAction(type = "${config.name}/set", payload = next))
  }
  private val wrappedAssign: StoreSetter<T> =
    config.middleware.foldRight(baseAssign) { layer, next -> layer(next) { flow.value } }

  override var value: T
    get() = flow.value
    set(next) {
      wrappedAssign(next)
    }

  fun dispatch(action: ReduxAction): T {
    val prev = flow.value
    val next = currentReducer(prev, action)
    // PrevState diff suppression: notify listeners ONLY when state actually changed.
    if (next != prev) {
      flow.value = next
      if (!destroyed) {
        listeners.toList().forEach { it(next, prev) }
      }
    }
    return flow.value
  }

  @Composable
  override fun observe(): T = flow.collectAsState().value

  override fun subscribe(listener: (current: T, previous: T) -> Unit): () -> Unit {
    if (destroyed) return {}
    listeners += listener
    return { listeners.remove(listener) }
  }

  /** Clears listeners and replaces the reducer with `() -> initialState`, resetting the store. */
  override fun destroy() {
    destroyed = true
    listeners.clear()
    currentReducer = { _, _ -> initialState }
    flow.value = initialState
  }
}

class ReduxStateProvider : StateProvider {
  val name: String = "redux"

  override fun <T> createStore(initial: T): ReduxStore<T> = ReduxStore(ReduxStoreConfig(initial = initial))

  fun <T> createStore(config: ReduxStoreConfig<T>): ReduxStore<T> = ReduxStore(config)

  fun createCombinedStore(slices: List<ReduxSlice<Any?>>): ReduxStore<Map<String, Any?>> {
    val initial = linkedMapOf<String, Any?>()
    for (slice in slices) {
      initial[slice.name] = slice.initialState
    }
    return ReduxStore(
      ReduxStoreConfig(
        initial = initial.toMap(),
        name = "combined",
        reducer = { state, action ->
          val next = linkedMapOf<String, Any?>()
          var changed = false
          for (slice in slices) {
            val prevSlice = state[slice.name]
            val nextSlice = slice.reduce(prevSlice, action)
            if (nextSlice != prevSlice) changed = true
            next[slice.name] = nextSlice
          }
          if (changed) next.toMap() else state
        },
      ),
    )
  }
}

fun createReduxStateProvider(): ReduxStateProvider = ReduxStateProvider()

// ============================================================================
// 43. @molecule/app-state-zustand
// ============================================================================

data class ZustandPersistOptions<T>(
  val name: String,
  val storage: Storage,
  val encode: (T) -> String,
  val decode: (String) -> T,
  val partialize: ((T) -> T)? = null,
  val merge: ((persisted: T, initial: T) -> T)? = null,
  val onError: (Throwable) -> Unit = {},
)

data class ZustandStoreConfig<T>(
  val initial: T,
  val middleware: List<StoreMiddleware<T>> = emptyList(),
  val persist: ZustandPersistOptions<T>? = null,
)

class ZustandSelector<S, R>(
  private val selector: (S) -> R,
  private val equalityFn: (R, R) -> Boolean = { a, b -> a == b },
) {
  operator fun invoke(state: S): R = selector(state)

  fun equalsSlice(
    previous: R,
    current: R,
  ): Boolean = equalityFn(previous, current)
}

fun <S, R> createZustandSelector(
  selector: (S) -> R,
  equalityFn: (R, R) -> Boolean = { a, b -> a == b },
): ZustandSelector<S, R> = ZustandSelector(selector, equalityFn)

private fun <T> hydrateZustandInitial(config: ZustandStoreConfig<T>): T {
  val persist = config.persist ?: return config.initial
  return try {
    val raw = persist.storage.get(persist.name) ?: return config.initial
    val decoded = persist.decode(raw)
    persist.merge?.invoke(decoded, config.initial) ?: decoded
  } catch (t: Throwable) {
    persist.onError(t)
    config.initial
  }
}

class ZustandStore<T>(
  val config: ZustandStoreConfig<T>,
) : MoleculeState<T> {
  private val flow = MutableStateFlow(hydrateZustandInitial(config))
  private val listeners = mutableSetOf<(T, T) -> Unit>()

  private val baseAssign: StoreSetter<T> = { next ->
    val prev = flow.value
    if (next != prev) {
      flow.value = next
      persistBestEffort(next)
      listeners.toList().forEach { it(next, prev) }
    }
  }
  private val dispatch: StoreSetter<T> =
    config.middleware.foldRight(baseAssign) { layer, next -> layer(next) { flow.value } }

  private fun persistBestEffort(state: T) {
    val persist = config.persist ?: return
    try {
      val toStore = persist.partialize?.invoke(state) ?: state
      persist.storage.put(persist.name, persist.encode(toStore))
    } catch (t: Throwable) {
      persist.onError(t)
    }
  }

  override var value: T
    get() = flow.value
    set(next) {
      dispatch(next)
    }

  @Composable
  override fun observe(): T = flow.collectAsState().value

  override fun subscribe(listener: (current: T, previous: T) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  fun <R> subscribeWithSelector(
    selector: ZustandSelector<T, R>,
    listener: (current: R, previous: R) -> Unit,
  ): () -> Unit {
    var lastSlice = selector(flow.value)
    return subscribe { current, _ ->
      val nextSlice = selector(current)
      if (!selector.equalsSlice(lastSlice, nextSlice)) {
        val prevSlice = lastSlice
        lastSlice = nextSlice
        listener(nextSlice, prevSlice)
      }
    }
  }

  fun <R> subscribeWithSelector(
    selector: (T) -> R,
    equalityFn: (R, R) -> Boolean = { a, b -> a == b },
    listener: (current: R, previous: R) -> Unit,
  ): () -> Unit = subscribeWithSelector(createZustandSelector(selector, equalityFn), listener)

  override fun destroy() {
    listeners.clear()
  }
}

class ZustandStateProvider : StateProvider {
  val name: String = "zustand"

  override fun <T> createStore(initial: T): ZustandStore<T> = ZustandStore(ZustandStoreConfig(initial = initial))

  fun <T> createStore(config: ZustandStoreConfig<T>): ZustandStore<T> = ZustandStore(config)
}

fun createZustandStateProvider(): ZustandStateProvider = ZustandStateProvider()

// ============================================================================
// 44. @molecule/app-storage-async-storage
// ============================================================================

interface AsyncStorageDriver {
  suspend fun getItem(key: String): String?

  suspend fun setItem(
    key: String,
    value: String,
  )

  suspend fun removeItem(key: String)

  suspend fun getAllKeys(): List<String>

  suspend fun multiGet(keys: List<String>): List<Pair<String, String?>>

  suspend fun multiSet(entries: List<Pair<String, String>>)

  suspend fun multiRemove(keys: List<String>)

  suspend fun clear()
}

class InMemoryAsyncStorageDriver : AsyncStorageDriver {
  private val entries = linkedMapOf<String, String>()
  var multiGetCalls: Int = 0
    private set
  var multiSetCalls: Int = 0
    private set
  var multiRemoveCalls: Int = 0
    private set
  var clearCalls: Int = 0
    private set

  fun putRaw(
    key: String,
    value: String,
  ) {
    entries[key] = value
  }

  fun snapshotRaw(): Map<String, String> = entries.toMap()

  override suspend fun getItem(key: String): String? = entries[key]

  override suspend fun setItem(
    key: String,
    value: String,
  ) {
    entries[key] = value
  }

  override suspend fun removeItem(key: String) {
    entries.remove(key)
  }

  override suspend fun getAllKeys(): List<String> = entries.keys.toList()

  override suspend fun multiGet(keys: List<String>): List<Pair<String, String?>> {
    multiGetCalls += 1
    return keys.map { it to entries[it] }
  }

  override suspend fun multiSet(entries: List<Pair<String, String>>) {
    multiSetCalls += 1
    for ((k, v) in entries) {
      this.entries[k] = v
    }
  }

  override suspend fun multiRemove(keys: List<String>) {
    multiRemoveCalls += 1
    for (k in keys) {
      entries.remove(k)
    }
  }

  override suspend fun clear() {
    clearCalls += 1
    entries.clear()
  }
}

data class AsyncStorageConfig(
  val prefix: String = "",
  val onWarn: (String) -> Unit = {},
)

class AsyncStorageBondProvider(
  val config: AsyncStorageConfig = AsyncStorageConfig(),
  private val driver: AsyncStorageDriver? = InMemoryAsyncStorageDriver(),
) : TypedStorageProvider {
  val name: String = "async-storage"

  private fun requireDriver(): AsyncStorageDriver =
    driver
      ?: throw I18nError(
        i18nKey = "storage.asyncStorage.unavailable",
        fallback = "AsyncStorage driver is not available.",
      )

  private fun prefixed(key: String): String = "${config.prefix}$key"

  override suspend fun <T> get(
    key: String,
    decode: (String) -> T,
  ): T? {
    val active = requireDriver()
    val raw =
      try {
        active.getItem(prefixed(key))
      } catch (c: CancellationException) {
        throw c
      } catch (e: Throwable) {
        config.onWarn("AsyncStorage read failed for '$key': ${e.message}")
        return null
      } ?: return null
    return try {
      decode(raw)
    } catch (e: Throwable) {
      config.onWarn("AsyncStorage decode failed for '$key': ${e.message}")
      null
    }
  }

  override suspend fun <T> set(
    key: String,
    value: T,
    encode: (T) -> String,
  ) {
    val active = requireDriver()
    try {
      active.setItem(prefixed(key), encode(value))
    } catch (c: CancellationException) {
      throw c
    } catch (e: Throwable) {
      throw I18nError(
        i18nKey = "storage.asyncStorage.writeFailed",
        fallback = "Failed to write key '{{key}}' to AsyncStorage.",
        i18nValues = mapOf("key" to key),
        cause = e,
      )
    }
  }

  override suspend fun remove(key: String) {
    requireDriver().removeItem(prefixed(key))
  }

  override suspend fun clear() {
    val active = requireDriver()
    if (config.prefix.isEmpty()) {
      active.clear()
    } else {
      val matching = active.getAllKeys().filter { it.startsWith(config.prefix) }
      if (matching.isNotEmpty()) {
        active.multiRemove(matching)
      }
    }
  }

  override suspend fun keys(): List<String> {
    val all = requireDriver().getAllKeys()
    return if (config.prefix.isEmpty()) {
      all
    } else {
      all.filter { it.startsWith(config.prefix) }.map { it.removePrefix(config.prefix) }
    }
  }

  override suspend fun <T> getMany(
    keys: Collection<String>,
    decode: (String) -> T,
  ): Map<String, T?> {
    val active = requireDriver()
    val keyList = keys.toList()
    if (keyList.isEmpty()) return emptyMap()
    val rawPairs = active.multiGet(keyList.map { prefixed(it) })
    val result = linkedMapOf<String, T?>()
    for (i in keyList.indices) {
      val logicalKey = keyList[i]
      val rawValue = rawPairs.getOrNull(i)?.second
      result[logicalKey] =
        if (rawValue == null) {
          null
        } else {
          try {
            decode(rawValue)
          } catch (e: Throwable) {
            // Single corrupt entry resolves to null without failing the batch.
            config.onWarn("AsyncStorage batch decode failed for '$logicalKey': ${e.message}")
            null
          }
        }
    }
    return result
  }

  override suspend fun <T> setMany(
    entries: Map<String, T>,
    encode: (T) -> String,
  ) {
    val active = requireDriver()
    if (entries.isEmpty()) return
    try {
      active.multiSet(entries.entries.map { (k, v) -> prefixed(k) to encode(v) })
    } catch (c: CancellationException) {
      throw c
    } catch (e: Throwable) {
      throw I18nError(
        i18nKey = "storage.asyncStorage.writeManyFailed",
        fallback = "Failed to write batch entries to AsyncStorage.",
        cause = e,
      )
    }
  }

  suspend fun removeMany(keys: Collection<String>) {
    val active = requireDriver()
    val list = keys.map { prefixed(it) }
    if (list.isNotEmpty()) {
      active.multiRemove(list)
    }
  }
}

fun createAsyncStorageBondProvider(
  config: AsyncStorageConfig = AsyncStorageConfig(),
  driver: AsyncStorageDriver? = InMemoryAsyncStorageDriver(),
): AsyncStorageBondProvider = AsyncStorageBondProvider(config, driver)

// ============================================================================
// 45. @molecule/app-storage-capacitor
// ============================================================================

interface CapacitorPreferencesDriver {
  suspend fun configure(group: String)

  suspend fun get(key: String): String?

  suspend fun set(
    key: String,
    value: String,
  )

  suspend fun remove(key: String)

  suspend fun clear()

  suspend fun keys(): List<String>
}

class InMemoryCapacitorPreferencesDriver : CapacitorPreferencesDriver {
  private val entries = linkedMapOf<String, String>()
  val configuredGroups: MutableList<String> = mutableListOf()

  fun putRaw(
    key: String,
    value: String,
  ) {
    entries[key] = value
  }

  fun snapshotRaw(): Map<String, String> = entries.toMap()

  override suspend fun configure(group: String) {
    configuredGroups += group
  }

  override suspend fun get(key: String): String? = entries[key]

  override suspend fun set(
    key: String,
    value: String,
  ) {
    entries[key] = value
  }

  override suspend fun remove(key: String) {
    entries.remove(key)
  }

  override suspend fun clear() {
    entries.clear()
  }

  override suspend fun keys(): List<String> = entries.keys.toList()
}

data class CapacitorStorageConfig(
  val prefix: String = "",
  val group: String? = null,
  val codecs: List<StorageCodec> = emptyList(),
  val onWarn: (String) -> Unit = {},
)

class CapacitorStorageBondProvider(
  val config: CapacitorStorageConfig = CapacitorStorageConfig(),
  private val plugin: CapacitorPreferencesDriver? = null,
  private val webFallback: Storage? = null,
) : TypedStorageProvider {
  val name: String = "capacitor"
  private var groupConfigured: Boolean = false

  val isUsingWebFallback: Boolean
    get() = plugin == null && webFallback != null

  private fun prefixed(key: String): String = "${config.prefix}$key"

  private fun matchingCodec(logicalKey: String): StorageCodec? = config.codecs.firstOrNull { it.matches(logicalKey) }

  private suspend fun ensureConfigured() {
    val activePlugin = plugin
    if (activePlugin != null) {
      val groupName = config.group
      if (!groupConfigured && !groupName.isNullOrBlank()) {
        groupConfigured = true
        activePlugin.configure(groupName)
      }
      return
    }
    if (webFallback == null) {
      throw I18nError(
        i18nKey = "storage.capacitor.unavailable",
        fallback = "Neither Capacitor Preferences nor web storage is available.",
      )
    }
  }

  private suspend fun readRaw(prefixedKey: String): String? {
    ensureConfigured()
    return plugin?.get(prefixedKey) ?: webFallback?.get(prefixedKey)
  }

  private suspend fun writeRaw(
    prefixedKey: String,
    value: String,
  ) {
    ensureConfigured()
    val activePlugin = plugin
    if (activePlugin != null) {
      activePlugin.set(prefixedKey, value)
    } else {
      webFallback?.put(prefixedKey, value)
    }
  }

  private suspend fun removeRaw(prefixedKey: String) {
    ensureConfigured()
    val activePlugin = plugin
    if (activePlugin != null) {
      activePlugin.remove(prefixedKey)
    } else {
      webFallback?.remove(prefixedKey)
    }
  }

  private suspend fun allRawKeys(): List<String> {
    ensureConfigured()
    return plugin?.keys() ?: webFallback?.keys().orEmpty()
  }

  /** Reads a [JsonElement], giving matching [StorageCodec] priority BEFORE JSON parsing. */
  suspend fun getJson(key: String): JsonElement? {
    val raw = readRaw(prefixed(key)) ?: return null
    val codec = matchingCodec(key)
    return try {
      if (codec != null) {
        codec.decode(raw)
      } else {
        Json.parseToJsonElement(raw)
      }
    } catch (e: Throwable) {
      config.onWarn("Capacitor storage decode failed for '$key': ${e.message}")
      null
    }
  }

  /** Writes a [JsonElement], giving matching [StorageCodec] priority BEFORE JSON serialization. */
  suspend fun setJson(
    key: String,
    value: JsonElement,
  ) {
    val codec = matchingCodec(key)
    val encoded = codec?.encode?.invoke(value) ?: value.toString()
    writeRaw(prefixed(key), encoded)
  }

  override suspend fun <T> get(
    key: String,
    decode: (String) -> T,
  ): T? {
    val raw = readRaw(prefixed(key)) ?: return null
    val codec = matchingCodec(key)
    return try {
      val effectiveRaw = codec?.decode?.invoke(raw)?.toString() ?: raw
      decode(effectiveRaw)
    } catch (e: Throwable) {
      config.onWarn("Capacitor storage decode failed for '$key': ${e.message}")
      null
    }
  }

  override suspend fun <T> set(
    key: String,
    value: T,
    encode: (T) -> String,
  ) {
    val codec = matchingCodec(key)
    val encoded =
      when {
        codec != null && value is JsonElement -> codec.encode(value)
        codec != null && value is String -> codec.encode(JsonPrimitive(value))
        else -> encode(value)
      }
    writeRaw(prefixed(key), encoded)
  }

  override suspend fun remove(key: String) {
    removeRaw(prefixed(key))
  }

  override suspend fun clear() {
    ensureConfigured()
    if (config.prefix.isEmpty()) {
      val activePlugin = plugin
      if (activePlugin != null) {
        activePlugin.clear()
      } else {
        webFallback?.clear()
      }
    } else {
      val matching = allRawKeys().filter { it.startsWith(config.prefix) }
      for (k in matching) {
        removeRaw(k)
      }
    }
  }

  override suspend fun keys(): List<String> {
    val rawKeys = allRawKeys()
    return if (config.prefix.isEmpty()) {
      rawKeys
    } else {
      rawKeys.filter { it.startsWith(config.prefix) }.map { it.removePrefix(config.prefix) }
    }
  }

  override suspend fun <T> getMany(
    keys: Collection<String>,
    decode: (String) -> T,
  ): Map<String, T?> {
    val out = linkedMapOf<String, T?>()
    for (k in keys) {
      out[k] = get(k, decode)
    }
    return out
  }

  override suspend fun <T> setMany(
    entries: Map<String, T>,
    encode: (T) -> String,
  ) {
    for ((k, v) in entries) {
      set(k, v, encode)
    }
  }

  suspend fun removeMany(keys: Collection<String>) {
    for (k in keys) {
      remove(k)
    }
  }
}

fun createCapacitorStorageBondProvider(
  config: CapacitorStorageConfig = CapacitorStorageConfig(),
  plugin: CapacitorPreferencesDriver? = null,
  webFallback: Storage? = null,
): CapacitorStorageBondProvider = CapacitorStorageBondProvider(config, plugin, webFallback)

// ============================================================================
// 46. @molecule/app-theme-css-variables
// ============================================================================

data class CssVariablesThemeConfig(
  val themes: List<AppTheme> = listOf(lightTheme, darkTheme),
  val defaultTheme: String? = null,
  val prefix: String = "mol",
  val applyToDocument: Boolean = true,
  val persistKey: String? = null,
  val storage: Storage? = null,
  val systemDefault: Boolean = false,
  val prefersDarkMode: () -> Boolean = { false },
)

data class CssVariablesDocumentTarget(
  var styleSheetId: String? = null,
  var styleSheetCss: String = "",
  val attributes: MutableMap<String, String> = linkedMapOf(),
  val modeRoot: MutableStyleModeRoot = MutableStyleModeRoot(),
)

/** Converts an [AppTheme] into prefixed `--<prefix>-*` CSS custom properties. */
fun themeToPrefixedCssVariables(
  theme: AppTheme,
  prefix: String = "mol",
): Map<String, String> {
  val p = "--$prefix"
  val c = theme.colors
  val sp = theme.spacing
  val r = theme.borderRadius
  val sh = theme.shadows
  val ty = theme.typography
  val bp = theme.breakpoints
  val tr = theme.transitions
  val z = theme.zIndex
  return linkedMapOf(
    "$p-color-background" to c.background,
    "$p-color-background-secondary" to c.backgroundSecondary,
    "$p-color-background-tertiary" to c.backgroundTertiary,
    "$p-color-surface" to c.surface,
    "$p-color-surface-secondary" to c.surfaceSecondary,
    "$p-color-surface-tertiary" to c.surfaceTertiary,
    "$p-color-text" to c.text,
    "$p-color-text-secondary" to c.textSecondary,
    "$p-color-text-tertiary" to c.textTertiary,
    "$p-color-text-inverse" to c.textInverse,
    "$p-color-primary" to c.primary,
    "$p-color-primary-light" to c.primaryLight,
    "$p-color-primary-dark" to c.primaryDark,
    "$p-color-secondary" to c.secondary,
    "$p-color-secondary-light" to c.secondaryLight,
    "$p-color-secondary-dark" to c.secondaryDark,
    "$p-color-border" to c.border,
    "$p-color-border-secondary" to c.borderSecondary,
    "$p-color-border-focus" to c.borderFocus,
    "$p-color-success" to c.success,
    "$p-color-success-light" to c.successLight,
    "$p-color-warning" to c.warning,
    "$p-color-warning-light" to c.warningLight,
    "$p-color-error" to c.error,
    "$p-color-error-light" to c.errorLight,
    "$p-color-info" to c.info,
    "$p-color-info-light" to c.infoLight,
    "$p-color-overlay" to c.overlay,
    "$p-color-shadow" to c.shadow,
    "$p-spacing-xs" to sp.xs,
    "$p-spacing-sm" to sp.sm,
    "$p-spacing-md" to sp.md,
    "$p-spacing-lg" to sp.lg,
    "$p-spacing-xl" to sp.xl,
    "$p-spacing-xxl" to sp.xxl,
    "$p-spacing-xxxl" to sp.xxxl,
    "$p-radius-none" to r.none,
    "$p-radius-sm" to r.sm,
    "$p-radius-md" to r.md,
    "$p-radius-lg" to r.lg,
    "$p-radius-xl" to r.xl,
    "$p-radius-full" to r.full,
    "$p-shadow-none" to sh.none,
    "$p-shadow-sm" to sh.sm,
    "$p-shadow-md" to sh.md,
    "$p-shadow-lg" to sh.lg,
    "$p-shadow-xl" to sh.xl,
    "$p-font-sans" to ty.fontFamily.sans,
    "$p-font-serif" to ty.fontFamily.serif,
    "$p-font-mono" to ty.fontFamily.mono,
    "$p-font-size-xs" to ty.fontSize.xs,
    "$p-font-size-sm" to ty.fontSize.sm,
    "$p-font-size-base" to ty.fontSize.base,
    "$p-font-size-lg" to ty.fontSize.lg,
    "$p-font-size-xl" to ty.fontSize.xl,
    "$p-font-size-xxl" to ty.fontSize.xxl,
    "$p-font-size-xxxl" to ty.fontSize.xxxl,
    "$p-font-size-xxxxl" to ty.fontSize.xxxxl,
    "$p-font-size-xxxxxl" to ty.fontSize.xxxxxl,
    "$p-font-weight-light" to ty.fontWeight.light.toString(),
    "$p-font-weight-normal" to ty.fontWeight.normal.toString(),
    "$p-font-weight-medium" to ty.fontWeight.medium.toString(),
    "$p-font-weight-semibold" to ty.fontWeight.semibold.toString(),
    "$p-font-weight-bold" to ty.fontWeight.bold.toString(),
    "$p-line-height-tight" to ty.lineHeight.tight.toString(),
    "$p-line-height-normal" to ty.lineHeight.normal.toString(),
    "$p-line-height-relaxed" to ty.lineHeight.relaxed.toString(),
    "$p-breakpoint-mobile-s" to bp.mobileS,
    "$p-breakpoint-mobile-m" to bp.mobileM,
    "$p-breakpoint-mobile-l" to bp.mobileL,
    "$p-breakpoint-tablet" to bp.tablet,
    "$p-breakpoint-laptop" to bp.laptop,
    "$p-breakpoint-laptop-l" to bp.laptopL,
    "$p-breakpoint-desktop" to bp.desktop,
    "$p-transition-fast" to tr.fast,
    "$p-transition-normal" to tr.normal,
    "$p-transition-slow" to tr.slow,
    "$p-z-base" to z.base.toString(),
    "$p-z-dropdown" to z.dropdown.toString(),
    "$p-z-sticky" to z.sticky.toString(),
    "$p-z-fixed" to z.fixed.toString(),
    "$p-z-modal-backdrop" to z.modalBackdrop.toString(),
    "$p-z-modal" to z.modal.toString(),
    "$p-z-popover" to z.popover.toString(),
    "$p-z-tooltip" to z.tooltip.toString(),
    "$p-z-toast" to z.toast.toString(),
  )
}

/** Generates zero-specificity `:where(...)` CSS blocks for registered themes. */
fun generateThemeCssRules(
  themes: List<AppTheme>,
  defaultTheme: AppTheme,
  prefix: String = "mol",
): String {
  val blocks = mutableListOf<String>()
  blocks += formatCssVariablesBlock(themeToPrefixedCssVariables(defaultTheme, prefix), ":where(:root)")
  for (mode in listOf(ThemeMode.Light, ThemeMode.Dark)) {
    val firstForMode = themes.firstOrNull { it.mode == mode }
    if (firstForMode != null) {
      val modeWire = mode.name.lowercase()
      blocks +=
        formatCssVariablesBlock(
          themeToPrefixedCssVariables(firstForMode, prefix),
          ":where([data-$prefix-mode=\"$modeWire\"])",
        )
    }
  }
  for (theme in themes) {
    blocks +=
      formatCssVariablesBlock(
        themeToPrefixedCssVariables(theme, prefix),
        ":where([data-$prefix-theme=\"${theme.name}\"])",
      )
  }
  return blocks.joinToString("\n")
}

class CssVariablesThemeProvider(
  val config: CssVariablesThemeConfig = CssVariablesThemeConfig(),
  val documentTarget: CssVariablesDocumentTarget = CssVariablesDocumentTarget(),
) : ThemeProvider {
  val name: String = "css-variables"

  private val themesMap = linkedMapOf<String, AppTheme>()
  private val listeners = mutableListOf<(AppTheme) -> Unit>()
  private val serverBaseline: AppTheme
  private var current: AppTheme

  init {
    val seedThemes = config.themes.ifEmpty { listOf(lightTheme, darkTheme) }
    for (t in seedThemes) {
      themesMap[t.name] = t
    }
    serverBaseline =
      config.defaultTheme?.let { themesMap[it] }
        ?: seedThemes.first()
    current = resolveInitialTheme(seedThemes)
    if (config.applyToDocument) {
      applyToDocumentTarget()
    }
  }

  private fun resolveInitialTheme(seedThemes: List<AppTheme>): AppTheme {
    // Restore priority: 1. persistKey + storage -> 2. systemDefault -> 3. defaultTheme -> 4. first theme.
    val persistKey = config.persistKey
    val storage = config.storage
    if (!persistKey.isNullOrBlank() && storage != null) {
      val saved =
        try {
          storage.get(persistKey)
        } catch (_: Throwable) {
          null
        }
      val persisted = saved?.let { themesMap[it] }
      if (persisted != null) return persisted
    }
    if (config.systemDefault) {
      val targetMode = if (config.prefersDarkMode()) ThemeMode.Dark else ThemeMode.Light
      val systemMatch = seedThemes.firstOrNull { it.mode == targetMode }
      if (systemMatch != null) return systemMatch
    }
    val namedDefault = config.defaultTheme?.let { themesMap[it] }
    if (namedDefault != null) return namedDefault
    return seedThemes.first()
  }

  private fun applyToDocumentTarget() {
    val p = config.prefix
    documentTarget.styleSheetId = "$p-theme-vars"
    documentTarget.styleSheetCss = generateThemeCssRules(themesMap.values.toList(), serverBaseline, p)
    val modeWire = current.mode.name.lowercase()
    documentTarget.attributes["data-$p-theme"] = current.name
    documentTarget.attributes["data-$p-mode"] = modeWire
    documentTarget.modeRoot.toggleClass("dark", current.mode == ThemeMode.Dark)
    documentTarget.modeRoot.toggleClass("light", current.mode == ThemeMode.Light)
    applyStyleMode(documentTarget.modeRoot, modeWire)
  }

  private fun persistBestEffort(themeName: String) {
    val persistKey = config.persistKey ?: return
    val storage = config.storage ?: return
    try {
      storage.put(persistKey, themeName)
    } catch (_: Throwable) {
      // Best-effort theme persistence.
    }
  }

  fun getCssVariables(): Map<String, String> = themeToPrefixedCssVariables(current, config.prefix)

  fun getGeneratedCss(): String = generateThemeCssRules(themesMap.values.toList(), serverBaseline, config.prefix)

  override fun getTheme(): AppTheme = current

  override fun setTheme(theme: AppTheme) {
    themesMap[theme.name] = theme
    current = theme
    persistBestEffort(theme.name)
    if (config.applyToDocument) {
      applyToDocumentTarget()
    }
    listeners.toList().forEach { it(current) }
  }

  override fun setTheme(name: String) {
    // CSS-variables invariant: unknown theme name is a silent no-op (no throw, no notify).
    val found = themesMap[name] ?: return
    setTheme(found)
  }

  override fun toggleMode() {
    val targetMode = if (current.mode == ThemeMode.Light) ThemeMode.Dark else ThemeMode.Light
    val next =
      themesMap.values.firstOrNull { it.mode == targetMode }
        ?: if (targetMode == ThemeMode.Dark) darkTheme else lightTheme
    setTheme(next)
  }

  override fun subscribe(listener: (AppTheme) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun getThemes(): List<AppTheme> = themesMap.values.toList()

  override fun getServerTheme(): AppTheme = serverBaseline
}

fun createCssVariablesThemeProvider(
  config: CssVariablesThemeConfig = CssVariablesThemeConfig(),
  documentTarget: CssVariablesDocumentTarget = CssVariablesDocumentTarget(),
): CssVariablesThemeProvider = CssVariablesThemeProvider(config, documentTarget)

// ============================================================================
// 47. @molecule/app-theme-css-variables-liquid-glass
// ============================================================================

private val liquidGlassBorderRadius =
  ThemeBorderRadius(
    none = "0px",
    sm = "8px",
    md = "12px",
    lg = "16px",
    xl = "22px",
    full = "9999px",
  )

val liquidGlassLightTheme: AppTheme =
  createLightTheme(
    name = "liquid-glass-light",
    colors =
      lightColors.copy(
        background = "#f5f5f7",
        backgroundSecondary = "#ebebf0",
        backgroundTertiary = "#e2e2e8",
        surface = "rgba(255, 255, 255, 0.55)",
        surfaceSecondary = "rgba(255, 255, 255, 0.4)",
        surfaceTertiary = "rgba(255, 255, 255, 0.25)",
        primary = "#0071e3",
        primaryLight = "#e8f3ff",
        primaryDark = "#0058b0",
        border = "rgba(255, 255, 255, 0.45)",
        borderSecondary = "rgba(0, 0, 0, 0.08)",
        borderFocus = "#0071e3",
      ),
    borderRadius = liquidGlassBorderRadius,
  )

val liquidGlassDarkTheme: AppTheme =
  createDarkTheme(
    name = "liquid-glass-dark",
    colors =
      darkColors.copy(
        background = "#0b0b0f",
        backgroundSecondary = "#14141a",
        backgroundTertiary = "#1e1e26",
        surface = "rgba(40, 40, 40, 0.55)",
        surfaceSecondary = "rgba(55, 55, 55, 0.45)",
        surfaceTertiary = "rgba(70, 70, 70, 0.35)",
        primary = "#0a84ff",
        primaryLight = "#1c3b5e",
        primaryDark = "#0066cc",
        border = "rgba(255, 255, 255, 0.14)",
        borderSecondary = "rgba(255, 255, 255, 0.08)",
        borderFocus = "#0a84ff",
      ),
    borderRadius = liquidGlassBorderRadius,
  )

fun createLiquidGlassThemeProvider(
  defaultTheme: String? = null,
  prefix: String = "mol",
  applyToDocument: Boolean = true,
  persistKey: String? = null,
  storage: Storage? = null,
  systemDefault: Boolean = false,
  prefersDarkMode: () -> Boolean = { false },
  documentTarget: CssVariablesDocumentTarget = CssVariablesDocumentTarget(),
): CssVariablesThemeProvider =
  CssVariablesThemeProvider(
    config =
      CssVariablesThemeConfig(
        themes = listOf(liquidGlassLightTheme, liquidGlassDarkTheme),
        defaultTheme = defaultTheme,
        prefix = prefix,
        applyToDocument = applyToDocument,
        persistKey = persistKey,
        storage = storage,
        systemDefault = systemDefault,
        prefersDarkMode = prefersDarkMode,
      ),
    documentTarget = documentTarget,
  )

// ============================================================================
// 48. @molecule/app-theme-nativewind
// ============================================================================

interface NativeWindStyleDriver {
  val currentAppearance: ThemeMode

  fun registerCompiledRootVariables(variables: Map<String, String>)

  fun setColorScheme(scheme: String)

  fun addAppearanceListener(listener: (ThemeMode) -> Unit): () -> Unit
}

class InMemoryNativeWindStyleDriver(
  initialAppearance: ThemeMode = ThemeMode.Light,
) : NativeWindStyleDriver {
  private var appearance: ThemeMode = initialAppearance
  private val listeners = mutableListOf<(ThemeMode) -> Unit>()
  val registeredVariablesHistory: MutableList<Map<String, String>> = mutableListOf()
  val colorSchemeHistory: MutableList<String> = mutableListOf()

  override val currentAppearance: ThemeMode
    get() = appearance

  override fun registerCompiledRootVariables(variables: Map<String, String>) {
    registeredVariablesHistory += variables
  }

  override fun setColorScheme(scheme: String) {
    colorSchemeHistory += scheme
  }

  override fun addAppearanceListener(listener: (ThemeMode) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  fun emitAppearanceChange(mode: ThemeMode) {
    appearance = mode
    listeners.toList().forEach { it(mode) }
  }
}

data class NativeWindThemeConfig(
  val themes: List<AppTheme> = listOf(lightTheme, darkTheme),
  val defaultTheme: String? = null,
  val prefix: String = "mol",
  val persistKey: String? = "molecule-theme",
  val followSystem: Boolean = true,
  val isWeb: Boolean = false,
)

class NativeWindThemeProvider(
  val config: NativeWindThemeConfig = NativeWindThemeConfig(),
  private val asyncStorage: TypedStorageProvider? = null,
  private val styleDriver: NativeWindStyleDriver = InMemoryNativeWindStyleDriver(),
  val webDocumentTarget: CssVariablesDocumentTarget = CssVariablesDocumentTarget(),
  private val scope: CoroutineScope? = null,
) : ThemeProvider {
  val name: String = "nativewind"

  private val delegate =
    CssVariablesThemeProvider(
      config =
        CssVariablesThemeConfig(
          themes = config.themes,
          defaultTheme = config.defaultTheme,
          prefix = config.prefix,
          applyToDocument = false,
          systemDefault = config.followSystem,
          prefersDarkMode = { styleDriver.currentAppearance == ThemeMode.Dark },
        ),
    )

  var isFollowingSystem: Boolean = config.followSystem
    private set

  private var readyCompleted: Boolean = false
  private var pendingPersistTheme: String? = null
  private val appearanceUnsub: () -> Unit

  val isReady: Boolean
    get() = readyCompleted

  init {
    applyPlatformTheme(delegate.getTheme())
    appearanceUnsub =
      styleDriver.addAppearanceListener { mode ->
        if (isFollowingSystem) {
          val matching = delegate.getThemes().firstOrNull { it.mode == mode }
          if (matching != null && matching.name != delegate.getTheme().name) {
            delegate.setTheme(matching)
            applyPlatformTheme(delegate.getTheme())
          }
        }
      }
  }

  fun compiledRootVariables(): Map<String, String> = themeToPrefixedCssVariables(delegate.getTheme(), config.prefix)

  private fun applyPlatformTheme(theme: AppTheme) {
    val vars = themeToPrefixedCssVariables(theme, config.prefix)
    if (config.isWeb) {
      val p = config.prefix
      webDocumentTarget.styleSheetId = "$p-theme-vars"
      webDocumentTarget.styleSheetCss = formatCssVariablesBlock(vars, ":root")
      webDocumentTarget.attributes["data-$p-theme"] = theme.name
      webDocumentTarget.attributes["data-$p-mode"] = theme.mode.name.lowercase()
      webDocumentTarget.modeRoot.toggleClass("dark", theme.mode == ThemeMode.Dark)
      webDocumentTarget.modeRoot.toggleClass("light", theme.mode == ThemeMode.Light)
    } else {
      styleDriver.registerCompiledRootVariables(vars)
      styleDriver.setColorScheme(if (isFollowingSystem) "system" else theme.mode.name.lowercase())
    }
  }

  private fun scheduleAsyncPersist(themeName: String) {
    val key = config.persistKey ?: return
    val store = asyncStorage ?: return
    pendingPersistTheme = themeName
    scope?.launch {
      try {
        store.set(key, themeName) { it }
      } catch (_: Throwable) {
        // Best-effort async persistence.
      }
    }
  }

  /** Flushes any pending asynchronous theme persistence immediately. */
  suspend fun flushPersistence() {
    val key = config.persistKey ?: return
    val store = asyncStorage ?: return
    val name = pendingPersistTheme ?: return
    pendingPersistTheme = null
    try {
      store.set(key, name) { it }
    } catch (_: Throwable) {
      // Best-effort async persistence.
    }
  }

  /** Restores any asynchronously persisted theme selection and marks provider ready. */
  suspend fun awaitReady() {
    val key = config.persistKey
    val store = asyncStorage
    if (!key.isNullOrBlank() && store != null) {
      val saved =
        try {
          store.get(key) { it }
        } catch (_: Throwable) {
          null
        }
      val found = saved?.let { name -> delegate.getThemes().firstOrNull { it.name == name } }
      if (found != null) {
        isFollowingSystem = false
        delegate.setTheme(found)
        applyPlatformTheme(delegate.getTheme())
      }
    }
    readyCompleted = true
  }

  override fun getTheme(): AppTheme = delegate.getTheme()

  override fun setTheme(theme: AppTheme) {
    isFollowingSystem = false
    delegate.setTheme(theme)
    applyPlatformTheme(delegate.getTheme())
    scheduleAsyncPersist(theme.name)
  }

  override fun setTheme(name: String) {
    val exists = delegate.getThemes().any { it.name == name }
    if (!exists) return
    isFollowingSystem = false
    delegate.setTheme(name)
    applyPlatformTheme(delegate.getTheme())
    scheduleAsyncPersist(delegate.getTheme().name)
  }

  override fun toggleMode() {
    isFollowingSystem = false
    delegate.toggleMode()
    applyPlatformTheme(delegate.getTheme())
    scheduleAsyncPersist(delegate.getTheme().name)
  }

  override fun subscribe(listener: (AppTheme) -> Unit): () -> Unit = delegate.subscribe(listener)

  override fun getThemes(): List<AppTheme> = delegate.getThemes()

  override fun getServerTheme(): AppTheme? = delegate.getServerTheme()

  fun destroy() {
    appearanceUnsub()
  }
}

fun createNativeWindThemeProvider(
  config: NativeWindThemeConfig = NativeWindThemeConfig(),
  asyncStorage: TypedStorageProvider? = null,
  styleDriver: NativeWindStyleDriver = InMemoryNativeWindStyleDriver(),
  webDocumentTarget: CssVariablesDocumentTarget = CssVariablesDocumentTarget(),
  scope: CoroutineScope? = null,
): NativeWindThemeProvider = NativeWindThemeProvider(config, asyncStorage, styleDriver, webDocumentTarget, scope)

// ============================================================================
// 49. @molecule/app-ui-tailwind
// ============================================================================

val tailwindColorTokens: Map<String, String> =
  linkedMapOf(
    "background" to "var(--mol-color-background)",
    "background-secondary" to "var(--mol-color-background-secondary)",
    "background-tertiary" to "var(--mol-color-background-tertiary)",
    "surface" to "var(--mol-color-surface)",
    "surface-secondary" to "var(--mol-color-surface-secondary)",
    "surface-tertiary" to "var(--mol-color-surface-tertiary)",
    "foreground" to "var(--mol-color-text)",
    "foreground-secondary" to "var(--mol-color-text-secondary)",
    "foreground-tertiary" to "var(--mol-color-text-tertiary)",
    "foreground-inverse" to "var(--mol-color-text-inverse)",
    "primary" to "var(--mol-color-primary)",
    "primary-light" to "var(--mol-color-primary-light)",
    "primary-dark" to "var(--mol-color-primary-dark)",
    "secondary" to "var(--mol-color-secondary)",
    "secondary-light" to "var(--mol-color-secondary-light)",
    "secondary-dark" to "var(--mol-color-secondary-dark)",
    "border" to "var(--mol-color-border)",
    "border-secondary" to "var(--mol-color-border-secondary)",
    "border-focus" to "var(--mol-color-border-focus)",
    "success" to "var(--mol-color-success)",
    "success-light" to "var(--mol-color-success-light)",
    "warning" to "var(--mol-color-warning)",
    "warning-light" to "var(--mol-color-warning-light)",
    "error" to "var(--mol-color-error)",
    "error-light" to "var(--mol-color-error-light)",
    "info" to "var(--mol-color-info)",
    "info-light" to "var(--mol-color-info-light)",
    "overlay" to "var(--mol-color-overlay)",
    "shadow" to "var(--mol-color-shadow)",
  )

fun tailwindThemeVariables(
  theme: AppTheme = lightTheme,
  prefix: String = "mol",
): Map<String, String> {
  val out = linkedMapOf<String, String>()
  for ((token, _) in tailwindColorTokens) {
    val cssVarKey =
      when (token) {
        "foreground" -> "--$prefix-color-text"
        "foreground-secondary" -> "--$prefix-color-text-secondary"
        "foreground-tertiary" -> "--$prefix-color-text-tertiary"
        "foreground-inverse" -> "--$prefix-color-text-inverse"
        else -> "--$prefix-color-$token"
      }
    out["--color-$token"] = "var($cssVarKey)"
  }
  out["--spacing-xs"] = theme.spacing.xs
  out["--spacing-sm"] = theme.spacing.sm
  out["--spacing-md"] = theme.spacing.md
  out["--spacing-lg"] = theme.spacing.lg
  out["--spacing-xl"] = theme.spacing.xl
  out["--radius-sm"] = theme.borderRadius.sm
  out["--radius-md"] = theme.borderRadius.md
  out["--radius-lg"] = theme.borderRadius.lg
  out["--radius-xl"] = theme.borderRadius.xl
  out["--shadow-sm"] = theme.shadows.sm
  out["--shadow-md"] = theme.shadows.md
  out["--shadow-lg"] = theme.shadows.lg
  out["--font-sans"] = theme.typography.fontFamily.sans
  out["--font-serif"] = theme.typography.fontFamily.serif
  out["--font-mono"] = theme.typography.fontFamily.mono
  return out
}

fun textTone(tone: String): String =
  when (tone.lowercase()) {
    "primary" -> "text-primary"
    "secondary" -> "text-secondary"
    "muted" -> "text-foreground-secondary"
    "subtle" -> "text-foreground-tertiary"
    "inverse" -> "text-foreground-inverse"
    "success" -> "text-success"
    "warning" -> "text-warning"
    "error", "danger" -> "text-error"
    "info" -> "text-info"
    else -> "text-foreground"
  }

fun bgTone(tone: String): String =
  when (tone.lowercase()) {
    "primary" -> "bg-primary text-foreground-inverse"
    "secondary" -> "bg-secondary text-foreground-inverse"
    "surface" -> "bg-surface text-foreground"
    "muted" -> "bg-surface-secondary text-foreground"
    "success" -> "bg-success text-white"
    "warning" -> "bg-warning text-white"
    "error", "danger" -> "bg-error text-white"
    "info" -> "bg-info text-white"
    else -> "bg-background text-foreground"
  }

fun bgToneSubtle(tone: String): String =
  when (tone.lowercase()) {
    "primary" -> "bg-primary/10 text-primary"
    "secondary" -> "bg-secondary/10 text-secondary"
    "success" -> "bg-success/10 text-success"
    "warning" -> "bg-warning/10 text-warning"
    "error", "danger" -> "bg-error/10 text-error"
    "info" -> "bg-info/10 text-info"
    else -> "bg-surface-secondary text-foreground"
  }

fun borderTone(tone: String): String =
  when (tone.lowercase()) {
    "primary" -> "border-primary"
    "secondary" -> "border-secondary"
    "success" -> "border-success"
    "warning" -> "border-warning"
    "error", "danger" -> "border-error"
    "info" -> "border-info"
    "focus" -> "border-border-focus"
    else -> "border-border"
  }

private fun resolveContainerClasses(props: Map<String, Any?>): String {
  val responsive = props["responsive"] as? Boolean ?: true
  val maxWidth =
    when (props["maxWidth"]?.toString()?.lowercase()) {
      "sm" -> "max-w-screen-sm"
      "md" -> "max-w-screen-md"
      "lg" -> "max-w-screen-lg"
      "xl" -> "max-w-screen-xl"
      "2xl" -> "max-w-screen-2xl"
      "full" -> "max-w-full"
      else -> "max-w-7xl"
    }
  val padding = if (responsive) "px-4 sm:px-6 lg:px-8" else "px-4"
  return "mx-auto w-full $maxWidth $padding"
}

private fun resolveFlexClasses(props: Map<String, Any?>): String {
  val responsive = props["responsive"] as? Boolean ?: true
  val direction = props["direction"]?.toString()?.lowercase() ?: "row"
  val dirClass =
    when {
      direction == "col" || direction == "column" -> "flex-col"
      responsive -> "flex-col sm:flex-row"
      else -> "flex-row"
    }
  val gap = props["gap"]?.toString()?.takeIf { it.isNotBlank() }?.let { "gap-$it" } ?: "gap-4"
  val align = props["align"]?.toString()?.takeIf { it.isNotBlank() }?.let { "items-$it" }
  val justify = props["justify"]?.toString()?.takeIf { it.isNotBlank() }?.let { "justify-$it" }
  val wrap = if (props["wrap"] == true) "flex-wrap" else null
  return listOfNotNull("flex", dirClass, gap, align, justify, wrap).joinToString(" ")
}

private fun resolveGridClasses(props: Map<String, Any?>): String {
  val responsive = props["responsive"] as? Boolean ?: true
  val cols = (props["cols"] as? Number)?.toInt()?.coerceIn(1, 12) ?: 3
  val colClasses =
    if (!responsive || cols == 1) {
      "grid-cols-$cols"
    } else if (cols == 2) {
      "grid-cols-1 sm:grid-cols-2"
    } else {
      "grid-cols-1 sm:grid-cols-2 lg:grid-cols-$cols"
    }
  val gap = props["gap"]?.toString()?.takeIf { it.isNotBlank() }?.let { "gap-$it" } ?: "gap-4"
  return "grid $colClasses $gap"
}

private fun resolveTailwindButton(props: Map<String, Any?>): String {
  val base =
    "inline-flex items-center justify-center gap-2 rounded-md font-medium cursor-pointer transition-colors " +
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus disabled:opacity-50 disabled:pointer-events-none"
  val variant =
    when (props["variant"]?.toString()?.lowercase()) {
      "secondary" -> "bg-secondary text-foreground-inverse hover:bg-secondary-dark"
      "outline" -> "border border-border bg-transparent text-foreground hover:bg-surface-secondary"
      "ghost" -> "bg-transparent text-foreground hover:bg-surface-secondary"
      "danger", "error" -> "bg-error text-white hover:bg-error/90"
      "link" -> "bg-transparent text-primary underline-offset-4 hover:underline"
      else -> "bg-primary text-foreground-inverse hover:bg-primary-dark"
    }
  val size =
    when (props["size"]?.toString()?.lowercase()) {
      "xs" -> "h-7 px-2.5 text-xs"
      "sm" -> "h-8 px-3 text-sm"
      "lg" -> "h-11 px-6 text-base"
      "icon" -> "h-9 w-9 p-0"
      else -> "h-9 px-4 text-sm"
    }
  return tailwindMerge("$base $variant $size")
}

private fun resolveTailwindBadge(props: Map<String, Any?>): String {
  val tone = props["variant"]?.toString() ?: props["tone"]?.toString() ?: "default"
  val size =
    when (props["size"]?.toString()?.lowercase()) {
      "sm" -> "px-2 py-0.5 text-xs"
      "lg" -> "px-3 py-1 text-sm"
      else -> "px-2.5 py-0.5 text-xs"
    }
  return tailwindMerge("inline-flex items-center rounded-full font-medium ${bgToneSubtle(tone)} $size")
}

private val tailwindBaseEntries: Map<String, String> =
  linkedMapOf(
    "button" to resolveTailwindButton(emptyMap()),
    "input" to
      "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-foreground-tertiary focus:outline-none focus:ring-2 focus:ring-border-focus disabled:opacity-50",
    "textarea" to
      "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-foreground-tertiary focus:outline-none focus:ring-2 focus:ring-border-focus disabled:opacity-50",
    "select" to
      "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground cursor-pointer focus:outline-none focus:ring-2 focus:ring-border-focus disabled:opacity-50",
    "checkbox" to "h-4 w-4 rounded border border-border text-primary cursor-pointer focus:ring-2 focus:ring-border-focus",
    "checkFieldMark" to "pointer-events-none h-3.5 w-3.5 text-foreground-inverse",
    "radio" to "h-4 w-4 rounded-full border border-border text-primary cursor-pointer focus:ring-2 focus:ring-border-focus",
    "radioGroup" to "flex flex-col gap-2",
    "switch" to
      "inline-flex h-6 w-11 items-center rounded-full bg-surface-secondary cursor-pointer transition-colors data-[state=checked]:bg-primary",
    "card" to "rounded-lg border border-border bg-surface text-foreground shadow-sm",
    "cardHeader" to "flex flex-col gap-1.5 p-4",
    "cardTitle" to "text-lg font-semibold leading-tight text-foreground",
    "cardDescription" to "text-sm text-foreground-secondary",
    "cardContent" to "p-4 pt-0",
    "cardFooter" to "flex items-center gap-2 p-4 pt-0",
    "badge" to resolveTailwindBadge(emptyMap()),
    "alert" to "flex items-start gap-3 rounded-lg border border-border bg-surface p-4 text-sm text-foreground",
    "avatar" to
      "inline-flex h-10 w-10 items-center justify-center overflow-hidden rounded-full bg-surface-secondary text-sm font-medium text-foreground",
    "modal" to "fixed inset-0 z-50 flex items-center justify-center bg-surface border border-border rounded-xl p-6 shadow-xl",
    "dialogOverlay" to "fixed inset-0 z-40 bg-overlay",
    "toast" to "flex items-center gap-3 rounded-lg border border-border bg-surface p-4 text-sm text-foreground shadow-lg",
    "tooltip" to "z-50 rounded-md bg-foreground px-2.5 py-1.5 text-xs text-foreground-inverse shadow-md",
    "headerBar" to "sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border bg-surface px-4",
    "drawer" to "fixed inset-y-0 left-0 z-50 flex w-72 flex-col border-r border-border bg-surface p-4 shadow-xl",
    "dropdown" to "relative inline-block text-left",
    "dropdownContent" to "z-50 min-w-44 rounded-lg border border-border bg-surface p-1 shadow-lg",
    "tabs" to "flex flex-col gap-2",
    "tabsList" to "inline-flex items-center gap-1 rounded-lg bg-surface-secondary p-1",
    "tabTrigger" to
      "inline-flex items-center justify-center rounded-md px-3 py-1.5 text-sm font-medium cursor-pointer text-foreground-secondary hover:text-foreground data-[state=active]:bg-surface data-[state=active]:text-foreground",
    "actionSheet" to "fixed inset-x-0 bottom-0 z-50 rounded-t-2xl border-t border-border bg-surface p-4 shadow-2xl",
    "accordion" to "divide-y divide-border rounded-lg border border-border bg-surface",
    "pagination" to "inline-flex items-center gap-2",
    "progress" to "h-2 w-full overflow-hidden rounded-full bg-surface-secondary",
    "skeleton" to "animate-pulse rounded-md bg-surface-secondary",
    "spinner" to "inline-flex items-center justify-center text-primary",
    "table" to "w-full border-collapse text-left text-sm text-foreground",
    "separator" to "h-px w-full bg-border",
    "fieldWrapper" to "flex flex-col gap-1.5",
    "fieldLabel" to "text-sm font-medium text-foreground",
    "fieldHint" to "text-xs text-foreground-secondary",
    "fieldError" to "text-xs text-error",
    "prose" to "prose max-w-none text-foreground",
  )

private val tailwindResolvers: Map<String, (Map<String, Any?>) -> String> =
  mapOf(
    "button" to { props -> resolveTailwindButton(props) },
    "badge" to { props -> resolveTailwindBadge(props) },
    "card" to { props ->
      val pad =
        when (props["padding"]?.toString()?.lowercase()) {
          "none" -> "p-0"
          "sm" -> "p-3"
          "lg" -> "p-6"
          else -> "p-4"
        }
      tailwindMerge("${tailwindBaseEntries["card"].orEmpty()} $pad")
    },
    "alert" to { props ->
      val tone = props["variant"]?.toString() ?: props["tone"]?.toString() ?: "default"
      tailwindMerge("${tailwindBaseEntries["alert"].orEmpty()} ${borderTone(tone)} ${bgToneSubtle(tone)}")
    },
    "container" to { props -> resolveContainerClasses(props) },
    "flex" to { props -> resolveFlexClasses(props) },
    "grid" to { props -> resolveGridClasses(props) },
    "stack" to { props ->
      val gap = props["gap"]?.toString()?.takeIf { it.isNotBlank() }?.let { "gap-$it" } ?: "gap-4"
      "flex flex-col $gap"
    },
    "spacer" to { props ->
      val size = props["size"]?.toString()?.takeIf { it.isNotBlank() } ?: "4"
      "h-$size w-$size shrink-0"
    },
    "hiddenBelow" to { props ->
      val bp = props["breakpoint"]?.toString()?.takeIf { it.isNotBlank() } ?: "md"
      "hidden $bp:block"
    },
    "hiddenFrom" to { props ->
      val bp = props["breakpoint"]?.toString()?.takeIf { it.isNotBlank() } ?: "md"
      "block $bp:hidden"
    },
    "textTone" to { props -> textTone(props["tone"]?.toString().orEmpty()) },
    "bgTone" to { props -> bgTone(props["tone"]?.toString().orEmpty()) },
    "bgToneSubtle" to { props -> bgToneSubtle(props["tone"]?.toString().orEmpty()) },
    "borderTone" to { props -> borderTone(props["tone"]?.toString().orEmpty()) },
  )

val tailwindClassMap: UIClassMap =
  UIClassMap(
    entries = tailwindBaseEntries,
    resolvers = tailwindResolvers,
  )

/**
 * Extracts Tailwind utility classes referenced via a [UIClassMap] (`cm.get("key")`,
 * `cm.resolve("key")`, `cm.<key>`) inside [source] for CSS safelisting / bundle audits.
 */
fun classesUsedIn(
  source: String,
  classMap: UIClassMap = tailwindClassMap,
): Set<String> {
  val usedKeys = linkedSetOf<String>()
  val callPattern = Regex("""\b(?:cm|classMap)\s*\.\s*(?:get|resolve)\(\s*["']([A-Za-z0-9_-]+)["']""")
  for (m in callPattern.findAll(source)) {
    usedKeys += m.groupValues[1]
  }
  val propPattern = Regex("""\b(?:cm|classMap)\s*\.\s*([A-Za-z][A-Za-z0-9_-]*)""")
  for (m in propPattern.findAll(source)) {
    val key = m.groupValues[1]
    if (key !in setOf("get", "resolve", "cn", "sp", "when", "keys", "allEntries", "allResolvers")) {
      usedKeys += key
    }
  }
  val classes = linkedSetOf<String>()
  val allKeys = classMap.keys()
  for (key in usedKeys) {
    if (key in allKeys) {
      val resolved = classMap.resolve(key)
      for (token in resolved.split(Regex("""\s+"""))) {
        if (token.isNotBlank()) classes += token
      }
    }
  }
  return classes
}

// ============================================================================
// 50. @molecule/app-ui-tailwind-glass
// ============================================================================

val tailwindGlassOverrides: Map<String, String> =
  linkedMapOf(
    "card" to "${tailwindClassMap.get("card")} backdrop-blur-xl backdrop-saturate-150",
    "modal" to "${tailwindClassMap.get("modal")} backdrop-blur-2xl backdrop-saturate-[1.8]",
    "toast" to "${tailwindClassMap.get("toast")} backdrop-blur-xl backdrop-saturate-150",
    "tooltip" to "${tailwindClassMap.get("tooltip")} backdrop-blur-md backdrop-saturate-150",
    "headerBar" to "${tailwindClassMap.get("headerBar")} backdrop-blur-xl backdrop-saturate-[1.8]",
    "drawer" to "${tailwindClassMap.get("drawer")} backdrop-blur-2xl backdrop-saturate-[1.8]",
    "dropdownContent" to "${tailwindClassMap.get("dropdownContent")} backdrop-blur-xl backdrop-saturate-150",
    "tabsList" to "${tailwindClassMap.get("tabsList")} backdrop-blur-lg backdrop-saturate-150",
    "actionSheet" to "${tailwindClassMap.get("actionSheet")} backdrop-blur-2xl backdrop-saturate-[1.8]",
    "dialogOverlay" to "${tailwindClassMap.get("dialogOverlay")} backdrop-blur-md",
  )

val tailwindGlassClassMap: UIClassMap =
  extendClassMap(
    base = tailwindClassMap,
    overrides = tailwindGlassOverrides,
    resolverOverrides =
      mapOf(
        "card" to { props ->
          tailwindMerge("${tailwindClassMap.resolve("card", props)} backdrop-blur-xl backdrop-saturate-150")
        },
      ),
  )

// ============================================================================
// 51. @molecule/app-ui-nativewind
// ============================================================================

const val NATIVEWIND_SPLIT_CACHE_MAX_SIZE: Int = 4096

data class NativeGridInfo(
  val cols: Int? = null,
  val rows: Int? = null,
  val gap: String? = null,
  val colSpan: Int? = null,
  val alignItems: String? = null,
)

data class NativeSplitResult(
  val viewClass: String,
  val textClass: String,
  val descendantClasses: Map<String, String> = emptyMap(),
  val lineClamp: Int? = null,
  val truncate: Boolean = false,
  val grid: NativeGridInfo? = null,
  val lineHeightPx: Map<String, Int> = emptyMap(),
)

private val nativeSplitLruCache = LinkedHashMap<String, NativeSplitResult>()

fun clearNativeWindSplitCache() {
  nativeSplitLruCache.clear()
}

fun nativeWindSplitCacheSize(): Int = nativeSplitLruCache.size

private fun lruGet(key: String): NativeSplitResult? {
  val existing = nativeSplitLruCache.remove(key) ?: return null
  nativeSplitLruCache[key] = existing
  return existing
}

private fun lruPut(
  key: String,
  value: NativeSplitResult,
) {
  nativeSplitLruCache.remove(key)
  nativeSplitLruCache[key] = value
  if (nativeSplitLruCache.size > NATIVEWIND_SPLIT_CACHE_MAX_SIZE) {
    val oldestKey = nativeSplitLruCache.entries.firstOrNull()?.key
    if (oldestKey != null) {
      nativeSplitLruCache.remove(oldestKey)
    }
  }
}

private val NATIVE_FONT_SIZE_PX =
  mapOf(
    "text-xs" to (12 to 16),
    "text-sm" to (14 to 20),
    "text-base" to (16 to 24),
    "text-lg" to (18 to 28),
    "text-xl" to (20 to 28),
    "text-2xl" to (24 to 32),
    "text-3xl" to (30 to 36),
    "text-4xl" to (36 to 40),
    "text-5xl" to (48 to 48),
  )

private val NATIVE_LEADING_RATIO =
  mapOf(
    "leading-none" to 1.0,
    "leading-tight" to 1.25,
    "leading-snug" to 1.375,
    "leading-normal" to 1.5,
    "leading-relaxed" to 1.625,
    "leading-loose" to 2.0,
  )

private val NATIVE_BREAKPOINTS = setOf("sm", "md", "lg", "xl", "2xl")

private val DATA_VARIANT_REGEX = Regex("""^data-\[([^\]=]+)(?:=([^\]]+))?]:(.+)$""")
private val DESCENDANT_RULE_REGEX = Regex("""^\[&_([A-Za-z0-9_-]+)]:(.+)$""")
private val LINE_CLAMP_REGEX = Regex("""^line-clamp-(\d+)$""")
private val GRID_COLS_REGEX = Regex("""^grid-cols-(\d+)$""")
private val GRID_ROWS_REGEX = Regex("""^grid-rows-(\d+)$""")
private val COL_SPAN_REGEX = Regex("""^col-span-(\d+)$""")

private fun isNativeTextUtility(base: String): Boolean =
  base.startsWith("text-") ||
    base.startsWith("font-") ||
    base.startsWith("leading-") ||
    base.startsWith("tracking-") ||
    base.startsWith("whitespace-") ||
    base.startsWith("break-") ||
    base in
    setOf("underline", "line-through", "no-underline", "uppercase", "lowercase", "capitalize", "normal-case", "italic", "not-italic")

private fun isUnsupportedNativeUtility(base: String): Boolean =
  base.startsWith("backdrop-blur") ||
    base.startsWith("backdrop-saturate") ||
    base == "prose" ||
    base.startsWith("prose-") ||
    base.startsWith("cursor-") ||
    base == "transition" ||
    base.startsWith("transition-") ||
    base.startsWith("duration-") ||
    base.startsWith("outline-") ||
    base == "outline" ||
    base.startsWith("underline-offset-")

private fun splitPrefixAndBase(token: String): Pair<List<String>, String> {
  val prefixes = mutableListOf<String>()
  var depth = 0
  var start = 0
  for (i in token.indices) {
    when (token[i]) {
      '[' -> depth++
      ']' -> if (depth > 0) depth--
      ':' -> {
        if (depth == 0) {
          prefixes += token.substring(start, i)
          start = i + 1
        }
      }
    }
  }
  return prefixes to token.substring(start)
}

private fun rewriteNativeToken(token: String): String? {
  val (rawPrefixes, rawBase) = splitPrefixAndBase(token)
  if (isUnsupportedNativeUtility(rawBase)) return null
  val mappedBase =
    when (rawBase) {
      "fixed" -> "absolute"
      "sticky" -> "relative"
      else -> rawBase
    }
  val mappedPrefixes =
    rawPrefixes.map { pref ->
      when (pref) {
        "hover" -> "active"
        "focus-visible" -> "focus"
        else -> pref
      }
    }
  return if (mappedPrefixes.isEmpty()) mappedBase else "${mappedPrefixes.joinToString(":")}:$mappedBase"
}

private fun evaluateDataCondition(
  attr: String,
  expected: String?,
  data: Map<String, Any?>,
): Boolean {
  val direct =
    when {
      attr in data -> data[attr]
      "data-$attr" in data -> data["data-$attr"]
      else -> null
    }
  if (expected == null) {
    return when (direct) {
      null, false -> false
      is String -> direct.isNotEmpty() && !direct.equals("false", ignoreCase = true)
      else -> true
    }
  }
  val cleanedExpected = expected.trim('"', '\'')
  return direct?.toString() == cleanedExpected
}

/**
 * Splits a Tailwind utility string for React Native / NativeWind:
 * - Caches results in a 4096-entry LRU cache.
 * - Evaluates `data-[...]` variants against [data].
 * - Extracts `[&_tag]:*` descendant rules.
 * - Rewrites `fixed->absolute`, `sticky->relative`, `hover:->active:` and strips unsupported
 *   utilities (`backdrop-blur*`, `prose*`, `cursor-*`, etc.).
 * - Separates view vs text classes (merging [inheritedText]), injects `flex-row` on bare `flex`,
 *   blockifies out-of-flow inline displays, handles `truncate`/`line-clamp-*`, and computes
 *   grid metadata and per-breakpoint pixel `lineHeightPx`.
 */
fun splitForNative(
  className: String,
  inheritedText: String = "",
  data: Map<String, Any?> = emptyMap(),
): NativeSplitResult {
  val cacheKey =
    buildString {
      append(className)
      append('|')
      append(inheritedText)
      append('|')
      for (k in data.keys.sorted()) {
        append(k)
        append('=')
        append(data[k])
        append(';')
      }
    }
  lruGet(cacheKey)?.let { return it }

  val rawTokens = className.trim().split(Regex("""\s+""")).filter { it.isNotEmpty() }
  val viewTokens = mutableListOf<String>()
  val textTokens = mutableListOf<String>()
  val descendantMap = linkedMapOf<String, MutableList<String>>()

  if (inheritedText.isNotBlank()) {
    for (tok in inheritedText.trim().split(Regex("""\s+"""))) {
      if (tok.isNotEmpty()) {
        rewriteNativeToken(tok)?.let { textTokens += it }
      }
    }
  }

  var lineClamp: Int? = null
  var truncate = false
  var gridCols: Int? = null
  var gridRows: Int? = null
  var gridGap: String? = null
  var gridColSpan: Int? = null
  var gridAlignItems: String? = null
  var hasGrid = false

  val fontSizeByBp = linkedMapOf<String, Pair<Int, Int>>()
  val leadingRatioByBp = linkedMapOf<String, Double>()

  for (rawToken in rawTokens) {
    // 1. Evaluate data-[...] variants.
    val dataMatch = DATA_VARIANT_REGEX.matchEntire(rawToken)
    val effectiveToken =
      if (dataMatch != null) {
        val attr = dataMatch.groupValues[1]
        val expected = dataMatch.groupValues[2].takeIf { it.isNotEmpty() }
        val inner = dataMatch.groupValues[3]
        if (!evaluateDataCondition(attr, expected, data)) continue
        inner
      } else {
        rawToken
      }

    // 2. Extract [&_tag]:* descendant rules.
    val descMatch = DESCENDANT_RULE_REGEX.matchEntire(effectiveToken)
    if (descMatch != null) {
      val tag = descMatch.groupValues[1]
      val rule = rewriteNativeToken(descMatch.groupValues[2])
      if (rule != null) {
        descendantMap.getOrPut(tag) { mutableListOf() } += rule
      }
      continue
    }

    // 3. Rewrite unsupported/native-mapped tokens.
    val rewritten = rewriteNativeToken(effectiveToken) ?: continue
    val (prefixes, base) = splitPrefixAndBase(rewritten)
    val bp = prefixes.firstOrNull { it in NATIVE_BREAKPOINTS } ?: "base"

    // 4. Truncate & line-clamp.
    if (base == "truncate") {
      truncate = true
      viewTokens += "overflow-hidden"
      continue
    }
    val clampMatch = LINE_CLAMP_REGEX.matchEntire(base)
    if (clampMatch != null) {
      lineClamp = clampMatch.groupValues[1].toIntOrNull()
      continue
    }

    // 5. Grid metadata extraction.
    if (base == "grid") {
      hasGrid = true
    }
    GRID_COLS_REGEX.matchEntire(base)?.let {
      hasGrid = true
      gridCols = it.groupValues[1].toIntOrNull()
    }
    GRID_ROWS_REGEX.matchEntire(base)?.let {
      hasGrid = true
      gridRows = it.groupValues[1].toIntOrNull()
    }
    COL_SPAN_REGEX.matchEntire(base)?.let {
      hasGrid = true
      gridColSpan = it.groupValues[1].toIntOrNull()
    }
    if (base.startsWith("gap-")) {
      gridGap = base.removePrefix("gap-")
    }
    if (base.startsWith("items-")) {
      gridAlignItems = base.removePrefix("items-")
    }

    // 6. Font-size & leading pixel computation.
    NATIVE_FONT_SIZE_PX[base]?.let { fontSizeByBp[bp] = it }
    NATIVE_LEADING_RATIO[base]?.let { leadingRatioByBp[bp] = it }

    // 7. Split text vs view.
    if (isNativeTextUtility(base)) {
      textTokens += rewritten
    } else {
      viewTokens += rewritten
    }
  }

  // Blockify out-of-flow inline displays when `absolute` is present.
  val hasAbsolute = viewTokens.any { splitPrefixAndBase(it).second == "absolute" }
  val blockifiedView =
    if (hasAbsolute) {
      viewTokens
        .map { tok ->
          val (prefs, base) = splitPrefixAndBase(tok)
          val mapped =
            when (base) {
              "inline-flex" -> "flex"
              "inline", "inline-block" -> "block"
              else -> base
            }
          if (prefs.isEmpty()) mapped else "${prefs.joinToString(":")}:$mapped"
        }.toMutableList()
    } else {
      viewTokens
    }

  // Inject `flex-row` on bare `flex` without explicit flex-direction (RN defaults flexDirection to column).
  val hasFlex = blockifiedView.any { it == "flex" || it == "inline-flex" }
  val hasFlexDir =
    blockifiedView.any { tok ->
      val base = splitPrefixAndBase(tok).second
      base in setOf("flex-row", "flex-row-reverse", "flex-col", "flex-col-reverse")
    }
  if (hasFlex && !hasFlexDir) {
    blockifiedView += "flex-row"
  }

  val lineHeightPx = linkedMapOf<String, Int>()
  for ((bp, pair) in fontSizeByBp) {
    val (fontPx, defaultLeadingPx) = pair
    val ratio = leadingRatioByBp[bp]
    lineHeightPx[bp] = if (ratio != null) (fontPx * ratio).roundToInt() else defaultLeadingPx
  }

  val gridInfo =
    if (hasGrid) {
      NativeGridInfo(
        cols = gridCols,
        rows = gridRows,
        gap = gridGap,
        colSpan = gridColSpan,
        alignItems = gridAlignItems,
      )
    } else {
      null
    }

  val result =
    NativeSplitResult(
      viewClass = tailwindMerge(blockifiedView.joinToString(" ")),
      textClass = tailwindMerge(textTokens.joinToString(" ")),
      descendantClasses = descendantMap.mapValues { (_, list) -> list.joinToString(" ") },
      lineClamp = lineClamp,
      truncate = truncate,
      grid = gridInfo,
      lineHeightPx = lineHeightPx,
    )
  lruPut(cacheKey, result)
  return result
}

private fun rewriteClassStringForNative(raw: String): String =
  raw
    .trim()
    .split(Regex("""\s+"""))
    .filter { it.isNotEmpty() }
    .mapNotNull { rewriteNativeToken(it) }
    .joinToString(" ")

private val nativeWindOverrides: Map<String, String> =
  buildMap {
    for ((key, value) in tailwindClassMap.allEntries()) {
      put(key, rewriteClassStringForNative(value))
    }
    // Enforce 44px / 36px touch targets on interactive controls.
    put("button", tailwindMerge("${get("button").orEmpty()} min-h-[44px]"))
    put("input", tailwindMerge("${get("input").orEmpty()} min-h-[44px]"))
    put("select", tailwindMerge("${get("select").orEmpty()} min-h-[44px]"))
    put("tabTrigger", tailwindMerge("${get("tabTrigger").orEmpty()} min-h-[36px]"))
    put("switch", tailwindMerge("${get("switch").orEmpty()} min-h-[36px]"))
    // NativeWind metadata entries.
    put("nativeRootText", "text-base text-foreground font-sans")
    put("nativeButtonText", "text-sm font-medium text-foreground-inverse")
    put("nativeBlockTags", "div,p,section,article,header,footer,main,nav,aside,ul,ol,li,h1,h2,h3,h4,h5,h6")
    put("nativeBreakpoints", "sm:640,md:768,lg:1024,xl:1280,2xl:1536")
  }

val nativeWindClassMap: UIClassMap =
  extendClassMap(
    base = tailwindClassMap,
    overrides = nativeWindOverrides,
    resolverOverrides =
      tailwindClassMap.allResolvers().mapValues { (key, resolver) ->
        { props: Map<String, Any?> ->
          val rewritten = rewriteClassStringForNative(resolver(props))
          if (key == "button") tailwindMerge("$rewritten min-h-[44px]") else rewritten
        }
      },
  )

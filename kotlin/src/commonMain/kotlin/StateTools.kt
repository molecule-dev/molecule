package dev.molecule

import androidx.compose.runtime.Composable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

typealias StoreSetter<T> = (T) -> Unit
typealias StoreMiddleware<T> = (StoreSetter<T>, () -> T) -> StoreSetter<T>

fun <T> StateProvider.store(
  initial: T,
  vararg middleware: StoreMiddleware<T>,
): MoleculeState<T> {
  val inner = createStore(initial)
  val assign: StoreSetter<T> = { inner.value = it }
  val dispatch = middleware.foldRight(assign) { layer, next -> layer(next) { inner.value } }
  return object : MoleculeState<T> {
    override var value: T
      get() = inner.value
      set(next) {
        dispatch(next)
      }

    @Composable override fun observe() = inner.observe()

    override fun subscribe(listener: (T, T) -> Unit) = inner.subscribe(listener)

    override fun destroy() = inner.destroy()
  }
}

fun <T> loggerMiddleware(output: (T, T) -> Unit): StoreMiddleware<T> =
  { set, get ->
    { value ->
      val before = get()
      set(value)
      output(before, get())
    }
  }

fun <T> persistMiddleware(
  key: String,
  storage: Storage,
  encode: (T) -> String,
  decode: (String) -> T,
  onError: (Exception) -> Unit = {
  },
): StoreMiddleware<T> =
  { set, get ->
    try {
      storage.get(key)?.let { set(decode(it)) }
    } catch (failure: Exception) {
      onError(failure)
    }
    val persist: StoreSetter<T> = { value ->
      set(value)
      try {
        storage.put(key, encode(get()))
      } catch (failure: Exception) {
        onError(failure)
      }
    }
    persist
  }

fun <T> StateProvider.combineStores(stores: Map<String, MoleculeState<T>>): MoleculeState<Map<String, T>> {
  val children = stores.toMap()

  fun read() = children.mapValues { it.value.value }
  val aggregate = createStore(read())
  val cleanup = children.values.map { child -> child.subscribe { _, _ -> aggregate.value = read() } }
  return object : MoleculeState<Map<String, T>> {
    override var value: Map<String, T>
      get() = read()
      set(updates) {
        for ((key, item) in updates) children[key]?.value = item
      }

    @Composable override fun observe() = aggregate.observe()

    override fun subscribe(listener: (Map<String, T>, Map<String, T>) -> Unit) = aggregate.subscribe(listener)

    override fun destroy() {
      cleanup.forEach { it() }
      aggregate.destroy()
    }
  }
}

data class AsyncState<T>(
  val data: T,
  val loading: Boolean = false,
  val error: Throwable? = null,
)

class AsyncActions<T>(
  provider: StateProvider,
  private val initial: T,
) {
  val state = provider.createStore(AsyncState(initial))

  fun setData(data: T) = state.update { it.copy(data = data) }

  fun setLoading(loading: Boolean) = state.update { it.copy(loading = loading) }

  fun setError(error: Throwable?) = state.update { it.copy(error = error) }

  fun reset() {
    state.value = AsyncState(initial)
  }

  suspend fun <R> execute(action: suspend () -> R): R {
    state.update { it.copy(loading = true, error = null) }
    try {
      return action()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (failure: Exception) {
      setError(failure)
      throw failure
    } finally {
      setLoading(false)
    }
  }
}

data class OptimisticState<T>(
  val value: T,
  val pending: Boolean = false,
  val error: Throwable? = null,
)

/** Use the UI scope for writes and progress callbacks. Commits are serialized and intermediate edits coalesce. */
class OptimisticValue<T : Any>(
  initial: T,
  private val scope: CoroutineScope,
  private val equivalent: (T, T) -> Boolean = { a, b -> a == b },
  private val onError: (Exception, T) -> Unit = { _, _ -> },
  private val commit: suspend (next: T, previous: T, confirm: ((T) -> T) -> Unit) -> T?,
) {
  private var confirmed = initial
  private var desired = initial
  private var revision = 0L
  private var saving = false
  private val current = MutableStateFlow(OptimisticState(initial))
  val state: StateFlow<OptimisticState<T>> = current

  suspend fun settled() = state.first { !it.pending }

  fun update(change: (T) -> T) = set(change(desired))

  fun sync(value: T) {
    confirmed = value
    if (!saving) {
      desired = value
      current.value = current.value.copy(value = value)
    }
  }

  fun set(next: T) {
    revision++
    desired = next
    if (saving) {
      current.value = OptimisticState(next, pending = true)
      return
    }
    if (equivalent(next, confirmed)) {
      desired = confirmed
      current.value = OptimisticState(confirmed)
      return
    }
    saving = true
    scope.launch(start = CoroutineStart.UNDISPATCHED) { save() }
  }

  private suspend fun save() {
    var failure: Exception? = null
    try {
      while (true) {
        val sent = desired
        val ticket = revision
        var accepting = true
        var progressed = false
        current.value = OptimisticState(sent, pending = true)
        try {
          val result =
            commit(sent, confirmed) { change ->
              if (accepting) {
                confirmed = change(confirmed)
                progressed = true
              }
            }
          confirmed = result ?: if (progressed) confirmed else sent
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (error: Exception) {
          if (ticket == revision) failure = error
        } finally {
          accepting = false
        }
        if (ticket == revision || equivalent(desired, confirmed)) break
      }
    } finally {
      desired = confirmed
      saving = false
      current.value = OptimisticState(confirmed, error = failure)
      failure?.let { onError(it, confirmed) }
    }
  }
}

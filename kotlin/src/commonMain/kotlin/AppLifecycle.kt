@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlin.time.Clock

enum class AppState { Active, Inactive, Background, Unknown }

data class AppStateChange(
  val previous: AppState,
  val current: AppState,
  val timestamp: Long,
)

data class LaunchInfo(
  val coldStart: Boolean,
  val url: String? = null,
  val notification: String? = null,
  val extras: Map<String, String> = emptyMap(),
)

interface LifecycleProvider : AutoCloseable {
  val state: AppState
  val network: NetworkStatus?
  val battery: BatteryStatus?
  val launchInfo: LaunchInfo?

  fun onAppStateChange(listener: (AppStateChange) -> Unit): () -> Unit

  fun onNetworkChange(listener: (NetworkStatus) -> Unit): () -> Unit

  fun onBatteryChange(listener: (BatteryStatus) -> Unit): () -> Unit

  fun onTerminate(listener: () -> Unit): () -> Unit

  fun onUrlOpen(listener: (String) -> Unit): () -> Unit

  fun onMemoryWarning(listener: () -> Unit): () -> Unit

  fun networkOrDefault(): NetworkStatus = network ?: NetworkStatus(true, ConnectionType.Unknown)

  fun destroy() = close()
}

val lifecycleKey = Key<LifecycleProvider>("lifecycle")

/** Bind to the host UI dispatcher and release host listeners with close(). */
class AppLifecycle(
  private val registry: Registry,
  private val scope: CoroutineScope,
  initial: AppState = AppState.Unknown,
  override val launchInfo: LaunchInfo? = null,
  private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) : LifecycleProvider {
  override var state = initial
    private set
  override val network get() = registry.get(NativeServices.network)?.status
  override val battery get() = registry.get(NativeServices.battery)?.status
  private val changes = mutableSetOf<(AppStateChange) -> Unit>()
  private val urls = mutableSetOf<(String) -> Unit>()
  private val warnings = mutableSetOf<() -> Unit>()
  private val terminations = mutableSetOf<() -> Unit>()
  private val cleanup = mutableSetOf<() -> Unit>()
  private val networkListeners = mutableSetOf<(NetworkStatus) -> Unit>()
  private val batteryListeners = mutableSetOf<(BatteryStatus) -> Unit>()
  private var closed = false
  private var networkJob: Job? = null
  private var batteryJob: Job? = null

  private fun <T> subscribe(
    listeners: MutableSet<T>,
    listener: T,
  ): () -> Unit {
    check(!closed)
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  override fun onAppStateChange(listener: (AppStateChange) -> Unit) = subscribe(changes, listener)

  override fun onTerminate(listener: () -> Unit) = subscribe(terminations, listener)

  override fun onUrlOpen(listener: (String) -> Unit) = subscribe(urls, listener)

  override fun onMemoryWarning(listener: () -> Unit) = subscribe(warnings, listener)

  override fun onNetworkChange(listener: (NetworkStatus) -> Unit) = subscribe(networkListeners, listener)

  override fun onBatteryChange(listener: (BatteryStatus) -> Unit) = subscribe(batteryListeners, listener)

  fun observeDevices() {
    check(!closed)
    networkJob?.cancel()
    batteryJob?.cancel()
    networkJob =
      registry.get(NativeServices.network)?.let { provider ->
        scope.launch {
          provider.readings.changes().collect { change -> if (!closed) networkListeners.toList().forEach { it(change.current) } }
        }
      }
    batteryJob =
      registry.get(NativeServices.battery)?.let { provider ->
        scope.launch {
          provider.readings.changes().collect { change -> if (!closed) batteryListeners.toList().forEach { it(change.current) } }
        }
      }
  }

  fun onClose(action: () -> Unit) {
    if (closed)action() else cleanup.add(action)
  }

  fun transition(next: AppState) {
    if (closed || next == state)return
    val event = AppStateChange(state, next, clock())
    state = next
    changes.toList().forEach { it(event) }
  }

  fun openUrl(url: String) {
    if (!closed)urls.toList().forEach { it(url) }
  }

  fun warnMemory() {
    if (!closed)warnings.toList().forEach { it() }
  }

  fun terminate() {
    if (!closed)terminations.toList().forEach { it() }
  }

  override fun close() {
    if (closed)return
    closed = true
    networkJob?.cancel()
    batteryJob?.cancel()
    changes.clear()
    urls.clear()
    warnings.clear()
    terminations.clear()
    networkListeners.clear()
    batteryListeners.clear()
    val actions = cleanup.toList()
    cleanup.clear()
    actions.forEach { it() }
  }
}

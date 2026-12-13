@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

enum class RealtimeConnectionState {
  Connecting,
  Connected,
  Disconnected,
  Reconnecting,
}

data class RealtimeConnectionOptions(
  val autoReconnect: Boolean = true,
  val reconnectDelayMs: Long = 1_000L,
  val maxRetries: Int = 10,
  val auth: Map<String, JsonElement> = emptyMap(),
)

data class PresenceInfo(
  val clientId: String,
  val metadata: Map<String, JsonElement> = emptyMap(),
)

interface RealtimeConnection {
  suspend fun joinRoom(roomId: String)

  suspend fun leaveRoom(roomId: String)

  suspend fun send(
    event: String,
    data: JsonElement? = null,
  )

  suspend fun sendTo(
    roomId: String,
    event: String,
    data: JsonElement? = null,
  )

  fun on(
    event: String,
    handler: (JsonElement?) -> Unit,
  )

  fun off(
    event: String,
    handler: ((JsonElement?) -> Unit)? = null,
  )

  fun getPresence(roomId: String): List<PresenceInfo>

  fun onPresenceChange(handler: (presence: List<PresenceInfo>, roomId: String) -> Unit): () -> Unit

  fun disconnect()

  fun isConnected(): Boolean

  fun getState(): RealtimeConnectionState

  fun onReconnect(handler: () -> Unit): () -> Unit

  fun onStateChange(handler: (RealtimeConnectionState) -> Unit): () -> Unit
}

fun interface RealtimeClientProvider {
  suspend fun connect(
    url: String,
    options: RealtimeConnectionOptions,
  ): RealtimeConnection
}

data class RecordedRealtimeMessage(
  val roomId: String?,
  val event: String,
  val data: JsonElement?,
)

class InMemoryRealtimeConnection(
  val url: String,
  val options: RealtimeConnectionOptions,
  private val scope: CoroutineScope? = null,
  private val clientId: String = "client-1",
  private val reconnectCheck: (suspend (Int) -> Boolean)? = null,
  private val delayFn: suspend (Long) -> Unit = { delay(it) },
) : RealtimeConnection {
  private var state: RealtimeConnectionState = RealtimeConnectionState.Connected
  private val rooms = linkedSetOf<String>()
  private val presenceByRoom = mutableMapOf<String, MutableList<PresenceInfo>>()
  private val handlers = mutableMapOf<String, MutableList<(JsonElement?) -> Unit>>()
  private val presenceListeners = mutableListOf<(List<PresenceInfo>, String) -> Unit>()
  private val reconnectListeners = mutableListOf<() -> Unit>()
  private val stateListeners = mutableListOf<(RealtimeConnectionState) -> Unit>()
  private val sentLog = mutableListOf<RecordedRealtimeMessage>()
  private var reconnectJob: Job? = null
  private var manuallyDisconnected = false

  val sentMessages: List<RecordedRealtimeMessage> get() = sentLog.toList()
  val joinedRooms: Set<String> get() = rooms.toSet()

  private fun transition(next: RealtimeConnectionState) {
    if (state == next) return
    state = next
    stateListeners.toList().forEach { it(next) }
  }

  override suspend fun joinRoom(roomId: String) {
    require(roomId.isNotBlank()) { "roomId must not be blank" }
    rooms += roomId
    val list = presenceByRoom.getOrPut(roomId) { mutableListOf() }
    if (list.none { it.clientId == clientId }) {
      list += PresenceInfo(clientId = clientId, metadata = options.auth)
      notifyPresence(roomId)
    }
  }

  override suspend fun leaveRoom(roomId: String) {
    rooms.remove(roomId)
    val list = presenceByRoom[roomId] ?: return
    if (list.removeAll { it.clientId == clientId }) {
      notifyPresence(roomId)
    }
  }

  override suspend fun send(
    event: String,
    data: JsonElement?,
  ) {
    check(isConnected()) { "Realtime connection is not connected" }
    sentLog += RecordedRealtimeMessage(roomId = null, event = event, data = data)
  }

  override suspend fun sendTo(
    roomId: String,
    event: String,
    data: JsonElement?,
  ) {
    check(isConnected()) { "Realtime connection is not connected" }
    sentLog += RecordedRealtimeMessage(roomId = roomId, event = event, data = data)
  }

  override fun on(
    event: String,
    handler: (JsonElement?) -> Unit,
  ) {
    handlers.getOrPut(event) { mutableListOf() } += handler
  }

  override fun off(
    event: String,
    handler: ((JsonElement?) -> Unit)?,
  ) {
    if (handler == null) {
      handlers.remove(event)
    } else {
      handlers[event]?.remove(handler)
    }
  }

  override fun getPresence(roomId: String): List<PresenceInfo> = presenceByRoom[roomId]?.toList().orEmpty()

  override fun onPresenceChange(handler: (presence: List<PresenceInfo>, roomId: String) -> Unit): () -> Unit {
    presenceListeners += handler
    return { presenceListeners.remove(handler) }
  }

  fun emitIncoming(
    event: String,
    data: JsonElement? = null,
  ) {
    handlers[event]?.toList()?.forEach { it(data) }
  }

  fun updateRoomPresence(
    roomId: String,
    members: List<PresenceInfo>,
  ) {
    presenceByRoom[roomId] = members.toMutableList()
    notifyPresence(roomId)
  }

  fun simulateConnectionDrop() {
    if (manuallyDisconnected) return
    if (!options.autoReconnect || options.maxRetries <= 0) {
      transition(RealtimeConnectionState.Disconnected)
      return
    }
    transition(RealtimeConnectionState.Reconnecting)
    val coroutineScope = scope ?: return
    reconnectJob?.cancel()
    reconnectJob =
      coroutineScope.launch {
        var attempt = 0
        while (attempt < options.maxRetries && !manuallyDisconnected) {
          attempt++
          delayFn(options.reconnectDelayMs)
          if (manuallyDisconnected) return@launch
          val succeeded =
            try {
              reconnectCheck?.invoke(attempt) ?: true
            } catch (c: CancellationException) {
              throw c
            } catch (_: Throwable) {
              false
            }
          if (succeeded) {
            transition(RealtimeConnectionState.Connected)
            reconnectListeners.toList().forEach { it() }
            return@launch
          }
        }
        if (!manuallyDisconnected) {
          transition(RealtimeConnectionState.Disconnected)
        }
      }
  }

  override fun disconnect() {
    manuallyDisconnected = true
    reconnectJob?.cancel()
    reconnectJob = null
    rooms.clear()
    presenceByRoom.clear()
    transition(RealtimeConnectionState.Disconnected)
  }

  override fun isConnected(): Boolean = state == RealtimeConnectionState.Connected

  override fun getState(): RealtimeConnectionState = state

  override fun onReconnect(handler: () -> Unit): () -> Unit {
    reconnectListeners += handler
    return { reconnectListeners.remove(handler) }
  }

  override fun onStateChange(handler: (RealtimeConnectionState) -> Unit): () -> Unit {
    stateListeners += handler
    return { stateListeners.remove(handler) }
  }

  private fun notifyPresence(roomId: String) {
    val snapshot = getPresence(roomId)
    presenceListeners.toList().forEach { it(snapshot, roomId) }
  }
}

class InMemoryRealtimeProvider(
  private val scope: CoroutineScope? = null,
  private val clientId: String = "client-1",
  private val reconnectCheck: (suspend (Int) -> Boolean)? = null,
  private val delayFn: suspend (Long) -> Unit = { delay(it) },
) : RealtimeClientProvider {
  val connections = mutableListOf<InMemoryRealtimeConnection>()

  override suspend fun connect(
    url: String,
    options: RealtimeConnectionOptions,
  ): RealtimeConnection {
    val conn = InMemoryRealtimeConnection(url, options, scope, clientId, reconnectCheck, delayFn)
    connections += conn
    return conn
  }
}

val realtimeProviderKey = Key<RealtimeClientProvider>("realtime-provider")

fun Registry.setRealtimeProvider(provider: RealtimeClientProvider) = bond(realtimeProviderKey, provider)

fun Registry.hasRealtimeProvider(): Boolean = isBonded(realtimeProviderKey)

fun Registry.getRealtimeProvider(): RealtimeClientProvider = getProvider(realtimeProviderKey)

suspend fun Registry.connectRealtime(
  url: String,
  options: RealtimeConnectionOptions = RealtimeConnectionOptions(),
): RealtimeConnection = getRealtimeProvider().connect(url, options)

fun presenceMetadataOf(vararg pairs: Pair<String, JsonElement>): Map<String, JsonElement> = pairs.toMap()

fun realtimePayload(obj: JsonObject): JsonElement = obj

package dev.molecule
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class AnalyticsUser(
  val userId: String,
  val email: String? = null,
  val name: String? = null,
  val traits: JsonObject = JsonObject(emptyMap()),
)

data class AnalyticsEvent(
  val name: String,
  val properties: JsonObject = JsonObject(emptyMap()),
  val timestamp: String? = null,
  val userId: String? = null,
  val anonymousId: String? = null,
)

data class AnalyticsPage(
  val path: String,
  val url: String? = null,
  val name: String? = null,
  val category: String? = null,
  val referrer: String? = null,
  val properties: JsonObject = JsonObject(emptyMap()),
)

interface AnalyticsProvider {
  suspend fun identify(user: AnalyticsUser)

  suspend fun track(event: AnalyticsEvent)

  suspend fun page(view: AnalyticsPage)

  suspend fun group(
    id: String,
    traits: JsonObject,
  )

  suspend fun reset()

  suspend fun flush()
}

/** Optional tracking is installed explicitly by hosts after consent. */
sealed interface TrackingSignal {
  data class SignedIn(
    val user: Account,
    val registered: Boolean = false,
  ) : TrackingSignal

  data object SignedOut : TrackingSignal

  data class AuthFailure(
    val error: String,
  ) : TrackingSignal

  data class Route(
    val path: String,
    val search: String = "",
    val hash: String = "",
  ) : TrackingSignal

  data class RequestError(
    val status: Int,
    val method: String,
    val url: String,
    val message: String,
  ) : TrackingSignal

  data class Lifecycle(
    val current: String,
    val previous: String,
  ) : TrackingSignal

  data class DeepLink(
    val url: String,
  ) : TrackingSignal

  data class PushReceived(
    val id: String,
    val title: String,
    val foreground: Boolean,
  ) : TrackingSignal

  data class PushAction(
    val id: String,
    val title: String,
    val actionId: String?,
  ) : TrackingSignal
}

fun Registry.trackSignals(
  scope: CoroutineScope,
  events: Flow<TrackingSignal>,
  identity: (Account) -> AnalyticsUser? = { user ->
    user.id
      .takeIf {
        it.isNotBlank()
      }?.let { AnalyticsUser(it, user.email, user.name) }
  },
  onError: (Exception) -> Unit = {},
): () -> Unit {
  val job =
    scope.launch {
      suspend fun emit(action: suspend AnalyticsProvider.() -> Unit) {
        try {
          getProvider(Services.analytics).action()
        } catch (e: CancellationException) {
          throw e
        } catch (e: Exception) {
          onError(e)
        }
      }

      suspend fun event(
        name: String,
        fields: JsonObject = JsonObject(emptyMap()),
      ) = emit {
        track(AnalyticsEvent(name, redactLogData(fields) as JsonObject))
      }
      events.collect { signal ->
        when (signal) {
          is TrackingSignal.SignedIn -> {
            val user = identity(signal.user)
            if (user != null) emit { identify(user.copy(traits = redactLogData(user.traits) as JsonObject)) }
            event(
              if (signal.registered) "auth.register" else "auth.login",
              buildJsonObject {
                if (user !=
                  null
                ) {
                  put("userId", user.userId)
                }
              },
            )
          }
          TrackingSignal.SignedOut -> {
            event("auth.logout")
            emit { reset() }
          }
          is TrackingSignal.AuthFailure -> event("auth.error", buildJsonObject { put("error", signal.error) })
          is TrackingSignal.Route ->
            emit {
              page(AnalyticsPage(redactLogText(signal.path), redactLogText(signal.path + signal.search + signal.hash)))
            }
          is TrackingSignal.RequestError ->
            event(
              "http.error",
              buildJsonObject {
                put("method", signal.method)
                put("url", signal.url)
                put("status", signal.status)
                put("message", signal.message)
              },
            )
          is TrackingSignal.Lifecycle ->
            if (signal.current != signal.previous) {
              val name =
                when (signal.current) {
                  "active" -> "app.foreground"
                  "background" -> "app.background"
                  else -> null
                }
              if (name != null) event(name, buildJsonObject { put("previous", signal.previous) })
            }
          is TrackingSignal.DeepLink -> event("deeplink.open", buildJsonObject { put("url", signal.url) })
          is TrackingSignal.PushReceived ->
            event(
              "push.received",
              buildJsonObject {
                put("id", signal.id)
                put("title", signal.title)
                put("foreground", signal.foreground)
              },
            )
          is TrackingSignal.PushAction ->
            event(
              "push.tapped",
              buildJsonObject {
                put("id", signal.id)
                put("title", signal.title)
                signal.actionId?.let { put("actionId", it) }
              },
            )
        }
      }
    }
  return { job.cancel() }
}

class LocalAnalytics(
  private val sink: EventSink,
) : AnalyticsProvider {
  private var user: String? = null
  private var group: String? = null
  private val pending = mutableListOf<Event>()

  private fun queue(
    kind: String,
    name: String,
    data: JsonObject,
  ) {
    val attributes =
      (redactLogData(data) as JsonObject).mapValues { it.value.toString() } +
        listOfNotNull(user?.let { "userId" to it }, group?.let { "groupId" to it }).toMap()
    pending.add(Event(kind, redactLogText(name), attributes))
  }

  override suspend fun identify(user: AnalyticsUser) {
    this.user = user.userId
    queue("identify", user.userId, user.traits)
  }

  override suspend fun track(event: AnalyticsEvent) = queue("analytics", event.name, event.properties)

  override suspend fun page(view: AnalyticsPage) = queue("page", view.path, view.properties)

  override suspend fun group(
    id: String,
    traits: JsonObject,
  ) {
    group = id
    queue("group", id, traits)
  }

  override suspend fun reset() {
    user = null
    group = null
  }

  override suspend fun flush() {
    while (pending.isNotEmpty()) {
      sink.record(pending.first())
      pending.removeAt(0)
    }
  }
}
